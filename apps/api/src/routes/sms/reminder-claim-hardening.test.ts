/**
 * R2 (migration 0081) against real PostgreSQL, through the real worker job as seats_worker.
 * B1: a STOP after the claim blocks that reminder; an event cancelled after the claim still sends.
 * B2: a claim left by a stopped worker is recovered after the lease, never with a second send.
 * Every person, number and event is fictional. No network.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import pg from "pg";
import { RIVERSIDE, openHarness, ownerRows, seedMember, type Harness } from "@seats/people/test-harness";
import { admitLocalMockDelivery } from "../../../../../packages/db/src/migrate.ts";
import { passwords } from "../../../../../packages/db/test/support.ts";
import type { SmsProvider } from "../../../../../packages/domain/messaging/src/support.ts";
import { dispatchLocalEventReminders } from "../../../../worker/src/jobs/local-event-reminders.ts";

const MAC = "c".repeat(64);
const T0 = "2027-01-02T15:00:00Z"; // 10:00 in the ward's time zone: outside quiet hours, before expiry
let h: Harness;
let workerPool: pg.Pool;
const event = randomUUID();

async function rider(givenName: string, phone: string) {
  const person = (await seedMember(h, { givenName, birthDate: "1980-01-01", phone, messageLanguage: "en" })).actorId;
  await ownerRows(h, `INSERT INTO text_consent(tenant_id,person_id,phone,state,route,recorded_by,recorded_at)
    VALUES($1::uuid,$2::uuid,$3,'given','web',$2::uuid,now())`, [RIVERSIDE, person, phone]);
  return person;
}
/** A rider with a live required leg on the event, and a reminder row in `state`. Returns the notice id. */
async function recipient(person: string, state: string, extra: { claimedAt?: string | null; claimCount?: number; mac?: string | null } = {}) {
  const request = randomUUID(), pickup = randomUUID();
  await ownerRows(h, `INSERT INTO pickup_snapshot(tenant_id,snapshot_id,person_id,address_line,source,created_at)
    VALUES($1::uuid,$2::uuid,$3::uuid,'Fixture pickup','entered',now())`, [RIVERSIDE, pickup, person]);
  await ownerRows(h, `INSERT INTO ride_request(tenant_id,request_id,occurrence_id,requested_by,pickup_snapshot_id,confirmation_phase,version,occurrence_revision,created_command_id,received_at,created_at)
    VALUES($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,'in_window',1,1,gen_random_uuid(),now(),now())`, [RIVERSIDE, request, event, person, pickup]);
  await ownerRows(h, `INSERT INTO request_leg(tenant_id,request_id,leg,intent,state,required_from)
    VALUES($1::uuid,$2::uuid,'outbound','required','confirmed',now())`, [RIVERSIDE, request]);
  const rows = await ownerRows<{ notice: string }>(h, `INSERT INTO local_event_reminder_recipient
      (tenant_id,occurrence_id,revision,person_id,state,claimed_at,claim_count,witness_key_id,witness_mac)
    VALUES($1::uuid,$2::uuid,1,$3::uuid,$4,$5::timestamptz,$6,$7,$8) RETURNING notice_id::text AS notice`,
  [RIVERSIDE, event, person, state, extra.claimedAt ?? null, extra.claimCount ?? 0, extra.mac ? "local-fixture-v1" : null, extra.mac ?? null]);
  return rows[0]!.notice;
}
const row = async (notice: string) => (await ownerRows<{ state: string; witness_mac: string | null; claim_count: number; claimed: boolean }>(h,
  "SELECT state, witness_mac, claim_count, claimed_at IS NOT NULL AS claimed FROM local_event_reminder_recipient WHERE notice_id=$1::uuid", [notice]))[0]!;
const clock = (at: string) => ownerRows(h, "UPDATE local_event_reminder SET fixture_now=$1::timestamptz WHERE occurrence_id=$2::uuid", [at, event]);

/** The real job on the real worker role. `afterClaim` runs between the committed claim and the witness. */
async function runJob(afterClaim?: () => Promise<unknown>) {
  const submitted: string[] = [], logs: Record<string, unknown>[] = [];
  const provider: SmsProvider = {
    prepareSubmission: () => ({ version: "v1", keyId: "local-fixture-v1", mac: MAC }),
    submit: async (message) => { submitted.push(message.to); return { kind: "accepted" } as never; },
    lookup: async () => null,
  };
  const pool = { query: async (sql: string, params?: unknown[]) => {
    const result = await workerPool.query(sql, params);
    if (afterClaim && sql.includes("seats_claim_local_event_reminders")) await afterClaim();
    return result;
  } } as unknown as pg.Pool;
  await dispatchLocalEventReminders(pool, provider, false, (e) => logs.push(e));
  return { submitted, logs };
}

before(async () => {
  h = await openHarness();
  await admitLocalMockDelivery(h.ownerUrl, "test");
  const { worker } = await passwords();
  const url = new URL(h.ownerUrl);
  url.username = "seats_worker";
  url.password = worker;
  workerPool = new pg.Pool({ connectionString: url.toString(), max: 1 });
  const leader = (await seedMember(h, { givenName: "Lee", birthDate: "1975-01-01", phone: "+15550127000" })).actorId;
  const series = randomUUID(), outbox = randomUUID();
  await ownerRows(h, `INSERT INTO event_series (tenant_id, series_id, label, start_local, duration_minutes, venue, effective_from, version, kind)
    VALUES ($1::uuid, $2::uuid, 'R2 social', '18:00', 60, 'Hall', '2027-01-03', 1, 'one_off')`, [RIVERSIDE, series]);
  await ownerRows(h, `INSERT INTO occurrence (tenant_id, occurrence_id, series_id, local_date, start_local, venue, status, revision, input_version, progress_version, kind)
    VALUES ($1::uuid, $2::uuid, $3::uuid, '2027-01-03', '18:00', 'Hall', 'scheduled', 1, 1, 0, 'one_off')`, [RIVERSIDE, event, series]);
  await ownerRows(h, `INSERT INTO one_off_event (tenant_id, occurrence_id, timezone, starts_at, ends_at, destination_place_id, destination_revision, draft, preview_digest,
      request_opens_at, confirmation_closes_at, publish_at, request_closes_at, driver_offer_opens_at, driver_offer_closes_at)
    VALUES ($1::uuid, $2::uuid, 'America/New_York', '2027-01-03T23:00Z', '2027-01-04T00:00Z', 'hall', 1, '{}', $3,
      '2027-01-01T12:00Z', '2027-01-02T12:00Z', '2027-01-02T12:00Z', '2027-01-03T12:00Z', '2027-01-01T12:00Z', '2027-01-02T12:00Z')`, [RIVERSIDE, event, "a".repeat(64)]);
  await ownerRows(h, `INSERT INTO one_off_event_revision (tenant_id, occurrence_id, revision, draft, preview_digest, status, recorded_by, recorded_at)
    VALUES ($1::uuid, $2::uuid, 1, '{}', $3, 'scheduled', $4::uuid, '2026-12-05T15:00Z')`, [RIVERSIDE, event, "a".repeat(64), leader]);
  await ownerRows(h, `INSERT INTO domain_outbox (tenant_id, outbox_id, command_id, intent, payload, created_at)
    VALUES ($1::uuid, $2::uuid, gen_random_uuid(), 'r2.fixture', '{}', now())`, [RIVERSIDE, outbox]);
  await ownerRows(h, `INSERT INTO local_event_reminder (tenant_id, occurrence_id, revision, source_outbox_id, scheduled_at, due_at, expires_at, state, fixture_now)
    VALUES ($1::uuid, $2::uuid, 1, $3::uuid, '2026-12-05T15:00Z', '2027-01-02T12:00Z', '2027-01-03T23:00Z', 'completed', $4::timestamptz)`, [RIVERSIDE, event, outbox, T0]);
});

after(async () => {
  await workerPool.end();
  await h.close();
});

test("B1: STOP recorded after the claim and before the send blocks that reminder", async () => {
  const bea = await rider("Bea", "+15550127001");
  const notice = await recipient(bea, "pending");
  const { submitted, logs } = await runJob(async () => {
    assert.deepEqual(await row(notice), { state: "claimed", witness_mac: null, claim_count: 1, claimed: true }, "the claim is stamped");
    // The same stored effect as a texted STOP: the reply handler's own function, as seats_app.
    const stop = await h.appPool.query("SELECT stopped FROM seats_twilio_reply_consent($1, 'stop', $2)", ["+15550127001", `SM${"7".repeat(32)}`]);
    assert.equal(stop.rows[0]?.stopped, true);
  });
  assert.deepEqual(submitted, [], "nothing reaches the provider");
  assert.deepEqual(await row(notice), { state: "suppressed", witness_mac: null, claim_count: 1, claimed: true });
  assert.deepEqual(logs, [{ event: "local-event-reminder-stopped-after-claim", count: 1 }]);
});

test("B1: an event cancelled after the claim still sends its one reminder", async () => {
  const cy = await rider("Cy", "+15550127002");
  const notice = await recipient(cy, "pending");
  const { submitted } = await runJob(() => ownerRows(h, "UPDATE occurrence SET status='cancelled' WHERE occurrence_id=$1::uuid", [event]));
  assert.deepEqual(submitted, ["+15550127002"]);
  assert.equal((await row(notice)).state, "sent");
  assert.equal((await row(notice)).witness_mac, MAC);
});

test("B2: a stale claim is recovered once after the lease, and a witnessed one is never resent", async () => {
  const people = await Promise.all(["Dee", "Eli", "Fay", "Gus", "Hal"].map((name, i) => rider(name, `+1555012701${i}`)));
  const lost = await recipient(people[0]!, "claimed", { claimedAt: T0, claimCount: 1 }); // worker died before the witness
  const witnessed = await recipient(people[1]!, "claimed", { claimedAt: T0, claimCount: 1, mac: MAC }); // died after it
  const twice = await recipient(people[2]!, "claimed", { claimedAt: T0, claimCount: 2 }); // already requeued once
  const fresh = await recipient(people[3]!, "claimed", { claimedAt: "2027-01-02T15:05:00Z", claimCount: 1 }); // inside the lease
  const legacy = await recipient(people[4]!, "claimed"); // claimed before 0081: no time, count 0

  await clock("2027-01-02T15:09:59Z");
  const early = await workerPool.query("SELECT requeued,uncertain,abandoned FROM public.seats_recover_stale_local_event_reminders()");
  assert.deepEqual(early.rows, [{ requeued: 0, uncertain: 0, abandoned: 0 }], "nothing moves inside the lease");
  assert.equal((await row(legacy)).claimed, true, "a pre-migration claim starts its lease when first seen");

  await clock("2027-01-02T15:10:00Z");
  const recovered = await workerPool.query("SELECT requeued,uncertain,abandoned FROM public.seats_recover_stale_local_event_reminders()");
  assert.deepEqual(recovered.rows, [{ requeued: 1, uncertain: 1, abandoned: 1 }]);
  assert.deepEqual(await row(lost), { state: "pending", witness_mac: null, claim_count: 1, claimed: false });
  assert.equal((await row(witnessed)).state, "uncertain");
  assert.equal((await row(twice)).state, "failed");
  assert.equal((await row(fresh)).state, "claimed");
  assert.equal((await row(legacy)).state, "claimed");

  // The worker that held the requeued claim is still alive and slow. While the row is pending its witness is refused.
  const witness = async () => (await workerPool.query(
    "SELECT public.seats_witness_local_event_reminder($1::uuid,'local-fixture-v1',$2,'+15550127010') AS outcome", [lost, MAC])).rows[0].outcome as string;
  assert.equal(await witness(), "stale");
  assert.equal((await row(lost)).witness_mac, null);
  // Once another worker has claimed the row again, the two holders race for one witness: the first
  // stores it and may send, the second is refused. Exactly one send either way.
  await ownerRows(h, "UPDATE local_event_reminder_recipient SET state='claimed',claimed_at=$2::timestamptz,claim_count=2 WHERE notice_id=$1::uuid", [lost, "2027-01-02T15:10:00Z"]);
  assert.deepEqual([await witness(), await witness()], ["stored", "stale"]);

  // One lease later the pre-migration claim (count 0) is requeued too, not stranded.
  await clock("2027-01-02T15:20:00Z");
  const later = await workerPool.query("SELECT requeued,uncertain,abandoned FROM public.seats_recover_stale_local_event_reminders()");
  // (`fresh` and `legacy` are requeued; `lost`, witnessed above and never finished, becomes uncertain.)
  assert.deepEqual(later.rows, [{ requeued: 2, uncertain: 1, abandoned: 0 }]);
  assert.equal((await row(lost)).state, "uncertain");
  assert.deepEqual(await row(legacy), { state: "pending", witness_mac: null, claim_count: 1, claimed: false });
});

test("0081 functions keep the definer, pinned search_path, owner and worker-only execute", async () => {
  const fns = await ownerRows<{ name: string; args: string; definer: boolean; config: string[] | null; owner: string; public_exec: boolean; worker_exec: boolean }>(h,
    `SELECT p.proname AS name, pg_get_function_identity_arguments(p.oid) AS args, p.prosecdef AS definer, p.proconfig AS config,
       pg_get_userbyid(p.proowner) AS owner, has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec,
       has_function_privilege('seats_worker', p.oid, 'EXECUTE') AS worker_exec
     FROM pg_proc p WHERE p.pronamespace='public'::regnamespace AND p.proname IN
       ('seats_witness_local_event_reminder','seats_recover_stale_local_event_reminders','seats_claim_local_event_reminders') ORDER BY 1,2`);
  assert.deepEqual(fns.map((f) => `${f.name}(${f.args})`), ["seats_claim_local_event_reminders()", "seats_claim_local_event_reminders(p_real_destinations boolean)",
    "seats_recover_stale_local_event_reminders()", "seats_witness_local_event_reminder(id uuid, key_id text, mac text, p_destination text)"]);
  for (const f of fns) {
    assert.deepEqual({ definer: f.definer, config: f.config, owner: f.owner, public_exec: f.public_exec, worker_exec: f.worker_exec },
      { definer: true, config: ["search_path=pg_catalog, pg_temp"], owner: "seats_publication_worker", public_exec: false, worker_exec: true }, f.name);
  }
});
