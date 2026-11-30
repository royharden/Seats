import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";
import { withTransaction } from "../../../packages/db/src/tx.ts";
import { authorizeCurrentPurpose } from "../../../packages/domain/auth/src/current-purpose.ts";
import { grantOccurrenceAudience, revokeOccurrenceAudience } from "../../../packages/domain/auth/src/occurrence-audience.ts";
import { canonicalEventStorage, executeOneOffEventCommand, previewAuthorizedOneOffEvent } from "../../../packages/domain/calendar/src/one-off-event-store.ts";
import { invalidateEventRevision } from "../../../packages/domain/calendar/src/event-revision-invalidation.ts";
import { SEED_DEFAULTS, seedWard, stackTarget } from "../src/seed-ward.ts";
import { sinkMessages, skip, stack, stackEnv, stackProcesses, until } from "./rd4-stack.ts";

test("a tomorrow-event deadline fires once; cancellation, expiry and elapsed deadlines send nothing", {skip, timeout: 240_000}, async t => {
  const config = await stackEnv();
  const processes = stackProcesses(config);
  assert.ok(!processes.compose, "use a dedicated PostgreSQL stack with journey-managed sink and worker for the offline-sink case");
  const app = new pg.Pool({ connectionString: config.APP_DATABASE_URL });
  const db = new pg.Client({ connectionString: stackTarget(stack!).ownerUrl });
  const rider = randomUUID();
  await db.connect();
  try {
    assert.equal((await db.query("SELECT count(*)::int AS n FROM domain_outbox")).rows[0].n, 0, "fresh fixture required");
    const seed = await seedWard(stackTarget(stack!).ownerUrl, { ...SEED_DEFAULTS, timezone: "UTC", wardName: randomUUID() });
    const ward = seed.wardId;
    const identity = { sessionId: randomUUID(), userId: (await db.query(
      "SELECT auth_user_id FROM person_auth_link WHERE person_id=$1", [seed.leaderPersonId])).rows[0].auth_user_id as string };
    await db.query(`INSERT INTO identity_session(id,user_id,token,expires_at,updated_at)
      VALUES($1,$2,$3,now()+interval '1 hour',now())`, [identity.sessionId, identity.userId, randomUUID()]);
    const actor = {tenantId: ward, actorId: seed.leaderPersonId, capabilities: ["member","super-leader"]};
    const ports = canonicalEventStorage(identity, {authorizeCurrentPurpose, grantOccurrenceAudience, revokeOccurrenceAudience}, invalidateEventRevision);
    const stopped = randomUUID(), former = randomUUID(), withdrawn = randomUUID();
    const riders = [rider, stopped, former, withdrawn];
    for (const [index, person] of riders.entries()) {
      const phone = `+120255501${48 + index}`;
      await db.query("INSERT INTO person(person_id,display_name,created_at) VALUES($1,'River',now())", [person]);
      await db.query("INSERT INTO membership(tenant_id,person_id,capabilities) VALUES($1,$2,ARRAY['member'])", [ward,person]);
      await db.query(`INSERT INTO people_profile(tenant_id,person_id,given_name,sex,car_seat_need,account_state,message_language,created_by,created_at)
        VALUES($1,$2,'River','unspecified','none','claimed','en',$2,now())`, [ward,person]);
      await db.query(`INSERT INTO contact_point(tenant_id,contact_id,person_id,kind,value,state,sign_in,added_by,created_at,verified_at)
        VALUES($1,gen_random_uuid(),$2,'phone',$3,'verified',true,$2,now(),now())`, [ward,person,phone]);
      await db.query(`INSERT INTO text_consent(tenant_id,person_id,phone,state,route,recorded_by,recorded_at)
        VALUES($1,$2,$3,'given','web',$2,now())`, [ward,person,phone]);
    }
    const tomorrow = new Date();
    tomorrow.setUTCDate(tomorrow.getUTCDate()+1);
    tomorrow.setUTCHours(16,0,0,0);
    const future = new Date(tomorrow.getTime()-4*3600000);
    const past = new Date(Date.now()-60_000);
    async function event(due: Date, audience = [rider]) {
      const opens = new Date(due.getTime()-3_600_000).toISOString();
      const draft = {
        label: "Tomorrow gathering", localDate: tomorrow.toISOString().slice(0,10),
        startLocal: "16:00", durationMinutes: 60, timezone: "UTC",
        destination: {label: "Fixture hall", placeId: "fixture-hall", revision: 1},
        deadlines: {requestOpensAt: opens, confirmationClosesAt: due.toISOString(),
          publishAt: new Date(tomorrow.getTime()-2*3_600_000).toISOString(),
          requestClosesAt: new Date(tomorrow.getTime()-3_600_000).toISOString()},
        driverOfferWindow: {opensAt: opens, closesAt: due.toISOString()},
      };
      // The delayed command has a valid historical application clock. Scheduling uses current DB time.
      const clock = {now: () => new Date(Math.min(Date.now(), Date.parse(opens)-1000))};
      const id = await withTransaction(app, async tx => {
        const preview = await previewAuthorizedOneOffEvent(tx,actor,draft,clock,ports,audience);
        assert.ok(preview, "leader may preview the rider's event");
        const result = await executeOneOffEventCommand(tx,actor,{
          tenant_context: ward, command_id: randomUUID(), expected_version: 0,
          payload: {action:"create",draft,previewDigest:preview.digest,audiencePersonIds:audience},
        },clock,ports);
        assert.equal(result.family,"committed");
        assert.equal(result.tuple?.confirmationClosesAt,due.toISOString());
        assert.ok(result.occurrenceId);
        return result.occurrenceId;
      });
      for (const person of audience) {
        const request=randomUUID(), pickup=randomUUID();
        await db.query(`INSERT INTO pickup_snapshot(tenant_id,snapshot_id,person_id,address_line,source,created_at)
          VALUES($1,$2,$3,'Fixture pickup','entered',now())`,[ward,pickup,person]);
        await db.query(`INSERT INTO ride_request(tenant_id,request_id,occurrence_id,requested_by,pickup_snapshot_id,confirmation_phase,version,occurrence_revision,created_command_id,received_at,created_at)
          VALUES($1,$2,$3,$4,$5,'in_window',1,1,gen_random_uuid(),now(),now())`,[ward,request,id,person,pickup]);
        await db.query(`INSERT INTO request_leg(tenant_id,request_id,leg,intent,state,required_from)
          VALUES($1,$2,'outbound','required','confirmed',now())`,[ward,request]);
      }
      return id;
    }
    const quietDue = new Date(tomorrow.getTime()-10*3_600_000);
    const live = await event(quietDue,riders);
    const cancelled = await event(future), expired = await event(future), elapsed = await event(past);
    const failure = await event(future);
    assert.equal((await db.query("SELECT count(*)::int n FROM domain_outbox WHERE tenant_id=$1 AND intent='calendar.event_create'",[ward])).rows[0].n,5);
    const scheduled=await db.query("SELECT occurrence_id FROM local_event_reminder WHERE tenant_id=$1 AND due_at>scheduled_at ORDER BY occurrence_id",[ward]);
    assert.deepEqual(scheduled.rows.map(r=>r.occurrence_id), [live,cancelled,expired,failure].sort());
    assert.ok(!scheduled.rows.some(r=>r.occurrence_id===elapsed));
    const cancellation = await withTransaction(app, tx => executeOneOffEventCommand(tx,actor,{
      tenant_context: ward, command_id: randomUUID(), expected_version: 1,
      payload:{action:"cancel",occurrenceId:cancelled},
    },{now:()=>new Date()},ports));
    assert.equal(cancellation.family,"committed");
    assert.equal(cancellation.committedVersion,2);

    const worker = new pg.Client({connectionString:processes.workerUrl});
    await worker.connect();
    try {
      await db.query("UPDATE local_event_reminder SET fixture_now=due_at-interval '1 second' WHERE tenant_id=$1",[ward]);
      assert.equal((await worker.query("SELECT public.seats_tick_local_event_reminders() n")).rows[0].n,0);
      assert.equal((await worker.query("SELECT * FROM public.seats_claim_local_event_reminders()")).rowCount,0);
    } finally { await worker.end(); }
    await db.query("UPDATE local_event_reminder SET fixture_now=CASE WHEN occurrence_id=$1 THEN expires_at ELSE due_at END WHERE tenant_id=$2",[expired,ward]);
    await processes.startWorker();
    const receipts=async()=> (await db.query("SELECT occurrence_id,revision,person_id,notice_id,state FROM local_event_reminder_recipient WHERE tenant_id=$1 ORDER BY notice_id",[ward])).rows;
    // The mock endpoint is offline for the failure case. Its ambiguous submission is terminal.
    await until("failed transport and quiet hold",async()=> {
      const states=await receipts();
      return states.some(r=>r.occurrence_id===failure && r.state==="uncertain") &&
        states.filter(r=>r.occurrence_id===live && r.state==="pending").length===4;
    },60_000,processes.workerLog);
    await processes.startSink();
    assert.equal((await sinkMessages(processes.sinkPort)).length,0);
    await db.query("UPDATE text_consent SET state='stopped',route='stop' WHERE tenant_id=$1 AND person_id=$2",[ward,stopped]);
    await db.query("UPDATE membership SET capabilities=ARRAY[]::text[] WHERE tenant_id=$1 AND person_id=$2",[ward,former]);
    await db.query(`UPDATE request_leg l SET state='cancelled',reason_class='withdrawn' FROM ride_request r
      WHERE r.tenant_id=l.tenant_id AND r.request_id=l.request_id AND r.tenant_id=$1 AND r.occurrence_id=$2 AND r.requested_by=$3`,[ward,live,withdrawn]);
    await db.query("UPDATE local_event_reminder SET fixture_now=due_at+interval '90 minutes' WHERE occurrence_id=$1",[live]);
    await until("one release and three suppressions",async()=> {
      const states=await receipts();
      return states.filter(r=>r.state==="sent").length===1 && states.filter(r=>r.state==="suppressed").length===3;
    },60_000,processes.workerLog);
    const rows=await receipts();
    assert.equal(rows.length,5);
    const sent=rows.find(r=>r.state==="sent");
    assert.ok(sent && sent.person_id===rider && sent.occurrence_id===live);
    assert.deepEqual(rows.filter(r=>r.state==="suppressed").map(r=>r.person_id).sort(),[stopped,former,withdrawn].sort());
    assert.deepEqual((await db.query("SELECT state FROM local_event_reminder WHERE tenant_id=$1 ORDER BY state",[ward])).rows.map(r=>r.state),
      ["completed","completed","expired","superseded"]);
    await processes.killWorker();
    await processes.startWorker();
    // Drive another real worker-role tick after restart, including a due scan and a fresh claim.
    const restarted = new pg.Client({connectionString:processes.workerUrl});
    await restarted.connect();
    try {
      assert.equal((await restarted.query("SELECT public.seats_tick_local_event_reminders() n")).rows[0].n,0);
      assert.equal((await restarted.query("SELECT * FROM public.seats_claim_local_event_reminders()")).rowCount,0);
    } finally { await restarted.end(); }
    const messages=await sinkMessages(processes.sinkPort);
    assert.equal(messages.length,1);
    assert.equal(messages[0]?.message.clientRef,sent.notice_id);
    assert.equal(messages[0]?.message.to,"+12025550148");
    assert.equal(messages[0]?.message.delivery,"mock");
    const witness = (await db.query("SELECT witness_key_id,witness_mac FROM local_event_reminder_recipient WHERE notice_id=$1",[sent.notice_id])).rows[0];
    assert.deepEqual(messages[0]?.message.witness,{version:"v1",keyId:witness.witness_key_id,mac:witness.witness_mac});
    assert.deepEqual(await receipts(),rows);
    t.diagnostic(JSON.stringify({live,revision:sent.revision,due:quietDue.toISOString(),cancelled,cancelRevision:2,expired,elapsed,failure,
      notice:sent.notice_id,sinkCount:messages.length,suppressed:3,terminal:"uncertain"}));
  } finally {
    await app.end();
    await db.end();
    await processes.stopAll();
  }
});
