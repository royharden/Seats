// RD-4 journey check: publication notices reach the local sink.
//
// Kind of check: real PostgreSQL (the stack's database, migrated with SEATS_ENV=local), the real
// worker entry (apps/worker/src/main.ts) and the real sink (infra/local/src/sink.ts). The worker
// and sink run as HOST PROCESSES started by this file, not as compose containers.
// The committed publication is SEEDED by seedPublication() below (allowed until RD-3 is merged):
// rows are written by the database owner with session_replication_role=replica, so foreign keys
// and triggers on the seeded rows are skipped. Everything after the seed (relay, source
// resolution, prepare, lease, origin, finalize, claim, witness, submit, record) is the product
// path run by the seats_worker login.
//
// Run from Seats-Bts with the pinned node, on a FRESH migrated database with nothing listening
// on the stack's sink port:
//   $env:SEATS_STACK='seats-omni21-dl4'
//   node --import tsx --test infra/local/journeys/rd4-notices.journey.ts
// Without SEATS_STACK the test is skipped, so a unit sweep that picks this file up is inert.
//
// What it asserts (WORK-PACKAGES.md, RD-4):
//   1. the sink holds exactly one rendered, mock-labelled notice for the rider and one for the
//      driver of the publication, addressed to their synthetic numbers;
//   2. the rider who stopped texts and the rider whose membership ended got nothing;
//   3. replaying every outbox row, and killing and restarting the worker, adds no message;
//   4. nobody else (a member outside the ride, a member of another ward) received anything.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import pg from "pg";
import { PGBOSS_SCHEMA } from "../../../packages/db/src/queues.ts";

// pg-boss is a dependency of @seats/db, not of the workspace root; resolve it from there.
interface Boss { start(): Promise<unknown>; send(name: string, data: object): Promise<unknown>; stop(options: object): Promise<unknown> }
async function loadPgBoss(): Promise<new (options: object) => Boss> {
  const resolved = createRequire(new URL("../../../packages/db/package.json", import.meta.url)).resolve("pg-boss");
  return (await import(pathToFileURL(resolved).href) as { PgBoss: new (options: object) => Boss }).PgBoss;
}

interface Recipient { personId: string; phone: string; outboxId: string }
interface Seed { tenantId: string; rider: Recipient; driver: Recipient; stopped: Recipient; ended: Recipient; outsiderPhones: string[] }
interface SinkEntry { id: string; delivery: string; message: Record<string, unknown> }

const stack = process.env.SEATS_STACK;
const skip = stack ? false : "SEATS_STACK is not set; this journey needs a stack database";
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..", "..");
const WITNESS_KEY = "5ea75000000000000000000000000000000000000000000000000000000010ca"; // compose.yaml fixture

async function stackEnv(): Promise<Record<string, string>> {
  const text = await readFile(path.join(here, "..", "environments", `${stack}.env`), "utf8");
  return Object.fromEntries(text.split(/\r?\n/).filter(line => /^[A-Z_]+=/.test(line))
    .map(line => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
}
async function sinkMessages(port: string): Promise<SinkEntry[]> {
  const response = await fetch(`http://127.0.0.1:${port}/messages`);
  assert.equal(response.status, 200);
  const body = await response.json() as { delivery: string; messages: SinkEntry[] };
  assert.equal(body.delivery, "mock");
  return body.messages;
}
const to = (entries: SinkEntry[], phone: string) => entries.filter(entry => entry.message.to === phone);

function host(script: string, env: Record<string, string>, lines: string[]): ChildProcess {
  const child = spawn(process.execPath, ["--import", "tsx", script], { cwd: root, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  for (const stream of [child.stdout!, child.stderr!]) stream.on("data", (chunk: Buffer) => { lines.push(...chunk.toString("utf8").split(/\r?\n/).filter(Boolean)); });
  return child;
}
async function until(what: string, check: () => boolean | Promise<boolean>, ms: number, lines: string[] = []): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { if (await check()) return; await delay(500); }
  assert.fail(`${what} within ${ms} ms\n${lines.slice(-25).join("\n")}`);
}
async function stop(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null) return;
  const gone = new Promise(resolve => child.once("exit", resolve));
  child.kill();
  await gone;
}

/** A committed publication, as the publication writer (packages/domain/dispatch/src/publication-sql.ts)
 * leaves it: one Sunday, one plan at revision 1, one outbound route, three riders on it, and four
 * messaging.dispatch outbox rows with their notices: the driver and each rider. Everyone is a
 * consenting member here; the test changes two of them afterwards. Fictional people, 202-555-01xx numbers. */
async function seedPublication(db: pg.Client, publicBaseUrl: string): Promise<Seed> {
  const id = randomUUID;
  const ward = id(), otherWard = id(), occurrence = id(), plan = id(), proposal = id(), route = id(), command = id();
  const people = {
    leader: { id: id(), name: "Lena", phone: "+12025550140" },
    driver: { id: id(), name: "Dario", phone: "+12025550141" },
    rider: { id: id(), name: "Rosa", phone: "+12025550142" },
    stopped: { id: id(), name: "Stella", phone: "+12025550143" },
    ended: { id: id(), name: "Edgar", phone: "+12025550144" },
    outsider: { id: id(), name: "Otto", phone: "+12025550145" },
  };
  const stranger = { id: id(), name: "Xena", phone: "+12025550146" }; // member of another ward
  const riders = [people.rider, people.stopped, people.ended].map(person => ({ person, assignment: id(), request: id() }));
  const q = (sql: string, params: unknown[] = []) => db.query(sql, params);
  await q("BEGIN");
  try {
    await q("SET LOCAL session_replication_role = replica");
    for (const [tenant, name] of [[ward, "RD-4 Notices Ward"], [otherWard, "RD-4 Other Ward"]]) {
      await q("INSERT INTO tenant(tenant_id,name,timezone) VALUES($1,$2,'America/New_York')", [tenant, name]);
      await q("INSERT INTO tenant_stream(tenant_id,version) VALUES($1,1)", [tenant]);
    }
    const members: [string, { id: string; name: string; phone: string }, string[], string][] = [
      ...Object.entries(people).map(([role, person]) =>
        [ward, person, role === "leader" ? ["member", "super-leader"] : ["member"], "given"] as [string, typeof person, string[], string]),
      [otherWard, stranger, ["member"], "given"],
    ];
    for (const [tenant, person, capabilities, consent] of members) {
      await q("INSERT INTO person(person_id,display_name,created_at) VALUES($1,$2,clock_timestamp())", [person.id, person.name]);
      await q(`INSERT INTO people_profile(tenant_id,person_id,given_name,sex,car_seat_need,account_state,message_language,created_by,created_at,revision)
        VALUES($1,$2,$3,'unspecified','none','claimed','en',$2,clock_timestamp(),1)`, [tenant, person.id, person.name]);
      await q("INSERT INTO membership(tenant_id,person_id,capabilities,revision) VALUES($1,$2,$3::text[],1)", [tenant, person.id, capabilities]);
      await q(`INSERT INTO contact_point(tenant_id,contact_id,person_id,kind,value,state,sign_in,added_by,created_at,verified_at,revision)
        VALUES($1,$2,$3,'phone',$4,'verified',true,$3,clock_timestamp(),clock_timestamp(),1)`, [tenant, id(), person.id, person.phone]);
      await q(`INSERT INTO text_consent(tenant_id,person_id,phone,state,route,recorded_by,recorded_at,revision)
        VALUES($1,$2,$3,$4,$5,$2,clock_timestamp(),1)`, [tenant, person.id, person.phone, consent, consent === "stopped" ? "stop" : "web"]);
    }
    // Next Sunday, in the ward's calendar.
    await q(`INSERT INTO occurrence(tenant_id,occurrence_id,series_id,local_date,start_local,venue,status,revision,input_version,progress_version,kind,publication_revision)
      VALUES($1,$2,$3,(current_date + ((7 - extract(isodow FROM current_date)::int) % 7 + 7))::date,'10:00','Riverside Chapel','scheduled',1,1,0,'sunday',1)`,
      [ward, occurrence, id()]);
    await q(`INSERT INTO dispatch_proposal(tenant_id,occurrence_id,proposal_id,tenant_version,input_version,progress_version,occurrence_revision,
        previous_plan_revision,policy_revision,config_revision,seed,candidate_fingerprint,result,publication_mode,created_at)
      VALUES($1,$2,$3,1,1,0,1,0,'rd4-seed','rd4-seed',1,'rd4-seed','{"unmet":[]}','weekly_automatic',clock_timestamp())`, [ward, occurrence, proposal]);
    await q(`INSERT INTO dispatch_plan(tenant_id,occurrence_id,plan_id,plan_revision,proposal_id,published_by,published_at)
      VALUES($1,$2,$3,1,$4,$5,clock_timestamp())`, [ward, occurrence, plan, proposal, people.leader.id]);
    await q(`INSERT INTO dispatch_route(tenant_id,occurrence_id,plan_id,route_id,offer_id,direction,driver_person_id,vehicle_id,
        driver_commitment_id,vehicle_commitment_id,candidate_id,added_minutes,timing_quality)
      VALUES($1,$2,$3,$4,$5,'outbound',$6,$7,$8,$9,'rd4-seed',6,'exact')`, [ward, occurrence, plan, route, id(), people.driver.id, id(), id(), id()]);
    for (const r of riders) {
      await q(`INSERT INTO dispatch_assignment_leg(tenant_id,assignment_id,occurrence_id,route_id,request_id,request_version,direction,pickup_snapshot_id,active)
        VALUES($1,$2,$3,$4,$5,1,'outbound',$6,true)`, [ward, r.assignment, occurrence, route, r.request, id()]);
      await q(`INSERT INTO dispatch_assignment_person(tenant_id,assignment_id,occurrence_id,request_id,direction,person_id,active)
        VALUES($1,$2,$3,$4,'outbound',$5,true)`, [ward, r.assignment, occurrence, r.request, r.person.id]);
    }
    const notice = async (recipient: { id: string }, audience: "driver" | "requester", about: typeof riders, params: Record<string, string>) => {
      const outbox = id(), template = audience === "driver" ? "driver-assignment.v1" : "rider-assignment.v1";
      const logicalKey = `${occurrence}/1/${recipient.id}/assignment/1`;
      const subjects = about.map(r => r.person.id), assignments = about.map(r => r.assignment);
      const payload = { tenantId: ward, occurrenceId: occurrence, recipientAudience: audience, aboutPersonIds: subjects, displayedSubjectIds: subjects,
        assignmentIds: assignments, occurrenceRevision: "1", planRevision: "1", recipientPersonId: recipient.id, recipientKind: "member",
        contactRevision: "1", template, templateVersion: "1", params, logicalKey, purpose: "assignment", expiresAt: null, locale: "en",
        consentRevision: "1", recipientAuthorityRevision: "1", planId: plan, outboxId: outbox, eventType: "dispatch.publication_notice",
        messagingPurpose: "messaging.dispatch", permittedPersonIds: [recipient.id] };
      await q(`INSERT INTO domain_outbox(tenant_id,outbox_id,command_id,intent,payload,created_at)
        VALUES($1,$2,$3,'messaging.dispatch',$4::jsonb,clock_timestamp())`, [ward, outbox, command, JSON.stringify(payload)]);
      await q(`INSERT INTO dispatch_publication_notice(tenant_id,occurrence_id,plan_id,outbox_id,logical_key,recipient_person_id,contact_revision,
          consent_revision,recipient_authority_revision,template,template_version,locale,purpose,params,expires_at,recipient_audience,occurrence_revision,change_class)
        VALUES($1,$2,$3,$4,$5,$6,'1','1','1',$7,'1','en','assignment',$8::jsonb,NULL,$9,1,NULL)`,
        [ward, occurrence, plan, outbox, logicalKey, recipient.id, template, JSON.stringify(params), audience]);
      for (const person of subjects) await q("INSERT INTO dispatch_notice_subject(tenant_id,source_outbox_id,person_id) VALUES($1,$2,$3)", [ward, outbox, person]);
      for (const assignment of assignments) await q(`INSERT INTO dispatch_notice_assignment(tenant_id,source_outbox_id,assignment_id,route_id,plan_id,plan_revision)
        VALUES($1,$2,$3,$4,$5,1)`, [ward, outbox, assignment, route, plan]);
      return outbox;
    };
    const riderParams = { driverFirstName: people.driver.name, vehicle: "Blue Corolla", readyWindow: "9:10 AM - 9:20 AM", leg: "outbound" };
    const driverOutbox = await notice(people.driver, "driver", riders, {
      firstNames: JSON.stringify(riders.map(r => r.person.name)),
      stops: JSON.stringify(riders.map((r, i) => ({ label: r.person.name, time: `9:${10 + i * 5} AM` }))),
      signInUrl: new URL("/app", publicBaseUrl).href, leg: "outbound" });
    const [riderOutbox, stoppedOutbox, endedOutbox] = [await notice(people.rider, "requester", [riders[0]!], riderParams),
      await notice(people.stopped, "requester", [riders[1]!], riderParams), await notice(people.ended, "requester", [riders[2]!], riderParams)];
    await q("COMMIT");
    const recipient = (person: { id: string; phone: string }, outboxId: string) => ({ personId: person.id, phone: person.phone, outboxId });
    return { tenantId: ward, driver: recipient(people.driver, driverOutbox), rider: recipient(people.rider, riderOutbox!),
      stopped: recipient(people.stopped, stoppedOutbox!), ended: recipient(people.ended, endedOutbox!),
      outsiderPhones: [people.outsider.phone, people.leader.phone, stranger.phone] };
  } catch (error) {
    await q("ROLLBACK");
    throw error;
  }
}

test("RD-4: one mock notice each for rider and driver; none for stopped, ended or outsiders; replay and restart add none", { skip, timeout: 180_000 }, async () => {
  const env = await stackEnv();
  const database = `127.0.0.1:${env.POSTGRES_PORT}/${env.POSTGRES_DB}`;
  const workerUrl = `postgres://seats_worker:${env.WORKER_PASSWORD ?? "seats_worker_local_fixture"}@${database}`;
  const publicBaseUrl = `http://127.0.0.1:${env.WEB_PORT}`, sinkPort = env.SINK_PORT!;
  const db = new pg.Client({ connectionString: `postgres://${env.POSTGRES_USER}:${env.POSTGRES_PASSWORD}@${database}` });
  const sinkLog: string[] = [], workerLog: string[] = [];
  let sink: ChildProcess | undefined, worker: ChildProcess | undefined;
  const startWorker = async () => {
    const from = workerLog.length;
    worker = host("apps/worker/src/main.ts", { SEATS_ENV: "local", WORKER_DATABASE_URL: workerUrl, PUBLIC_BASE_URL: publicBaseUrl,
      SINK_URL: `http://127.0.0.1:${sinkPort}`, LOCAL_PUBLICATION_WITNESS_KEY: WITNESS_KEY }, workerLog);
    await until("worker started with messaging.dispatch subscribed",
      () => workerLog.slice(from).some(line => line.includes('"event":"started"') && line.includes("messaging.dispatch")), 30_000, workerLog);
  };
  await db.connect();
  try {
    const marker = await db.query("SELECT 1 FROM pg_roles WHERE rolname='seats_local_mock_delivery'");
    assert.equal(marker.rowCount, 1, "database was not migrated with SEATS_ENV=local/test: mock delivery is not admitted");
    assert.equal((await db.query("SELECT count(*)::int AS n FROM domain_outbox")).rows[0].n, 0, "run on a fresh database");

    sink = host("infra/local/src/sink.ts", { SINK_LABEL: stack!, SINK_LISTEN_HOST: "127.0.0.1", SINK_LISTEN_PORT: sinkPort }, sinkLog);
    await until("sink listening", () => sinkLog.some(line => line.includes('"service":"sink"')), 20_000, sinkLog);
    assert.deepEqual(await sinkMessages(sinkPort), []);

    // At publication all four recipients are consenting members. Then, after the publication
    // and its outbox rows are committed and before any worker exists, one rider stops texts
    // (the statement the STOP ingress runs, messaging/src/ingress-repository.ts) and one
    // rider loses the member capability.
    const seed = await seedPublication(db, publicBaseUrl);
    const stoppedRow = await db.query(`UPDATE text_consent SET state='stopped',route='stop',recorded_at=clock_timestamp(),recorded_by=$2::uuid
      WHERE tenant_id=$1::uuid AND person_id=$2::uuid AND phone=$3 AND state='given'`, [seed.tenantId, seed.stopped.personId, seed.stopped.phone]);
    assert.equal(stoppedRow.rowCount, 1);
    // The membership row cannot be deleted: dispatch_publication_notice references it (23503).
    // Ended therefore means the row no longer carries the member capability.
    const endedRow = await db.query(`UPDATE membership SET capabilities=array_remove(capabilities,'member'),revision=revision+1
      WHERE tenant_id=$1::uuid AND person_id=$2::uuid AND 'member'=ANY(capabilities)`, [seed.tenantId, seed.ended.personId]);
    assert.equal(endedRow.rowCount, 1);
    await startWorker();

    // 1. The worker relays the four outbox rows and delivers two.
    let messages: SinkEntry[] = [];
    await until("rider and driver notices in the sink", async () => {
      messages = await sinkMessages(sinkPort);
      return to(messages, seed.rider.phone).length > 0 && to(messages, seed.driver.phone).length > 0;
    }, 60_000, workerLog);
    await until("all four outbox rows handed to the queue", async () =>
      (await db.query("SELECT count(*)::int AS n FROM domain_outbox WHERE handed_off_at IS NULL")).rows[0].n === 0, 20_000, workerLog);
    const settled = async (): Promise<void> => { await delay(8000); messages = await sinkMessages(sinkPort); };
    const expectTwo = async (when: string): Promise<void> => {
      await settled();
      for (const recipient of [seed.rider, seed.driver]) assert.equal(to(messages, recipient.phone).length, 1, `${when}: exactly one notice to ${recipient.phone}`);
      // 2 and 4.
      assert.equal(to(messages, seed.stopped.phone).length, 0, `${when}: stopped recipient received a notice`);
      assert.equal(to(messages, seed.ended.phone).length, 0, `${when}: ended member received a notice`);
      for (const phone of seed.outsiderPhones) assert.equal(to(messages, phone).length, 0, `${when}: outsider ${phone} received a notice`);
      assert.equal(messages.length, 2, `${when}: the sink holds something besides the two notices`);
      const attempts = await db.query(
        `SELECT i.source_outbox_id::text AS source, a.state, a.provider_sid, i.state AS intent_state
           FROM delivery_attempt a JOIN message_intent i ON i.tenant_id=a.tenant_id AND i.intent_id=a.intent_id`);
      assert.deepEqual(attempts.rows.map(row => row.source).sort(), [seed.rider.outboxId, seed.driver.outboxId].sort(), `${when}: delivery attempts`);
      for (const row of attempts.rows) {
        assert.equal(row.state, "provider_accepted");
        assert.equal(row.intent_state, "provider_accepted");
        assert.ok(messages.some(entry => entry.id === row.provider_sid), "sink id is the recorded provider sid");
      }
    };
    await expectTwo("first delivery");
    const rider = to(messages, seed.rider.phone)[0]!, driver = to(messages, seed.driver.phone)[0]!;
    for (const entry of [rider, driver]) {
      assert.equal(entry.delivery, "mock");
      assert.equal(entry.message.delivery, "mock");
      assert.equal(entry.message.channel, "sms");
      assert.doesNotMatch(String(entry.message.body), /\{\{|undefined|\[object|null/);
    }
    assert.match(String(rider.message.body), /Dario/, "rider's notice names the driver");
    assert.match(String(rider.message.body), /Blue Corolla/);
    assert.match(String(driver.message.body), /Rosa/, "driver's notice names the rider");
    // The stopped rider's intent exists but was never attempted; the ended member's source no longer resolves.
    const intents = await db.query("SELECT source_outbox_id::text AS source, state FROM message_intent");
    assert.equal(intents.rows.find(row => row.source === seed.stopped.outboxId)?.state, "pending");
    assert.equal(intents.rows.some(row => row.source === seed.ended.outboxId), false);

    // 3a. Replay every outbox row straight onto the queue the running worker consumes.
    const replay = async (): Promise<void> => {
      const boss = new (await loadPgBoss())({ connectionString: workerUrl, schema: PGBOSS_SCHEMA, createSchema: false, migrate: false, supervise: false, schedule: false, max: 2 });
      await boss.start();
      try {
        for (const recipient of [seed.rider, seed.driver, seed.stopped, seed.ended]) {
          await boss.send("messaging.dispatch", { tenant_id: seed.tenantId, outbox_id: recipient.outboxId, command_id: recipient.outboxId, payload: {} });
        }
      } finally {
        await boss.stop({ graceful: false });
      }
    };
    await replay();
    await expectTwo("after replay");

    // 3b. Kill the worker (no graceful stop), start it again, and replay once more.
    await stop(worker);
    await startWorker();
    await replay();
    await expectTwo("after worker restart and replay");
  } finally {
    await db.end();
    await stop(worker);
    await stop(sink);
  }
});
