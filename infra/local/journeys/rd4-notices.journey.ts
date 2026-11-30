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
//   $env:SEATS_STACK='seats-local'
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
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { PGBOSS_SCHEMA } from "../../../packages/db/src/queues.ts";
import { loadPgBoss, seedPublication, sinkMessages, skip, stackEnv, stackProcesses, to, until, zoneWhereQuiet, type SinkEntry } from "./rd4-stack.ts";
test("RD-4: one mock notice each for rider and driver; none for stopped, ended or outsiders; replay and restart add none", { skip, timeout: 360_000 }, async () => {
  const env = await stackEnv();
  const procs = stackProcesses(env);
  const { publicBaseUrl, sinkPort, workerUrl, workerLog } = procs, startWorker = procs.startWorker;
  const db = new pg.Client({ connectionString: `postgres://${env.POSTGRES_USER}:${env.POSTGRES_PASSWORD}@127.0.0.1:${env.POSTGRES_PORT}/${env.POSTGRES_DB}` });
  await db.connect();
  try {
    const marker = await db.query("SELECT 1 FROM pg_roles WHERE rolname='seats_local_mock_delivery'");
    assert.equal(marker.rowCount, 1, "database was not migrated with SEATS_ENV=local/test: mock delivery is not admitted");
    assert.equal((await db.query("SELECT count(*)::int AS n FROM domain_outbox")).rows[0].n, 0, "run on a fresh database");

    await procs.killWorker(); // nothing may consume before the seed and its changes are committed
    await procs.startSink();
    assert.deepEqual(await sinkMessages(sinkPort), []);

    // At publication all four recipients are consenting members. Then, after the publication
    // and its outbox rows are committed and before any worker exists, one rider stops texts
    // (the statement the STOP ingress runs, messaging/src/ingress-repository.ts) and one
    // rider loses the member capability.
    const seed = await seedPublication(db, publicBaseUrl, zoneWhereQuiet(false)); // daytime ward: nothing is held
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
      // A notice reaches the sink before its outcome is recorded; wait for the record, not a fixed time.
      await until(`${when}: both outcomes recorded`, async () => (await db.query(
        "SELECT count(*)::int AS n FROM delivery_attempt WHERE state<>'claimed'")).rows[0].n >= 2, 30_000, workerLog);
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
    // Wait for the worker to have handled both jobs (the stopped rider's intent written, the ended
    // member's job tried at least once) instead of a fixed settle: under load a fixed wait races it.
    await until("stopped rider's intent recorded and ended member's job tried", async () => {
      const stoppedIntent = await db.query("SELECT 1 FROM message_intent WHERE source_outbox_id=$1::uuid", [seed.stopped.outboxId]);
      const endedJob = await db.query(`SELECT 1 FROM ${PGBOSS_SCHEMA}.job WHERE name='messaging.dispatch' AND data->>'outbox_id'=$1
        AND (started_on IS NOT NULL OR state NOT IN ('created'))`, [seed.ended.outboxId]);
      return stoppedIntent.rowCount === 1 && (endedJob.rowCount ?? 0) > 0;
    }, 60_000, workerLog);
    const intents = await db.query("SELECT source_outbox_id::text AS source, state FROM message_intent");
    assert.equal(intents.rows.find(row => row.source === seed.stopped.outboxId)?.state, "pending");
    assert.equal(intents.rows.some(row => row.source === seed.ended.outboxId), false);

    // 3a. Replay every outbox row straight onto the queue the running worker consumes.
    const replay = async (): Promise<void> => {
      const boss = new (await loadPgBoss())({ connectionString: workerUrl, schema: PGBOSS_SCHEMA, createSchema: false, migrate: false, supervise: false, schedule: false, max: 2 });
      const replayIds: string[] = [];
      await boss.start();
      try {
        for (const recipient of [seed.rider, seed.driver, seed.stopped, seed.ended]) {
          // The fixture replays each source explicitly here and again after restart. An ambiguous
          // reservation is allowed to fail closed. Observe each invocation before counting sends.
          const jobId = await boss.send("messaging.dispatch", {
            tenant_id: seed.tenantId, outbox_id: recipient.outboxId, command_id: recipient.outboxId, payload: {},
          }, { retryLimit: 0 });
          assert.ok(typeof jobId === "string" && jobId.length > 0, "queue returned the replay job ID");
          replayIds.push(jobId);
        }
      } finally {
        await boss.stop({ graceful: false });
      }
      await until("all four replay jobs handled", async () => {
        const result = await db.query(`SELECT count(*)::int n FROM ${PGBOSS_SCHEMA}.job
          WHERE id=ANY($1::uuid[]) AND state IN ('completed','failed')`, [replayIds]);
        return result.rows[0].n === replayIds.length;
      }, 120_000, workerLog);
    };
    await replay();
    await expectTwo("after replay");

    // 3b. Kill the worker (no graceful stop), start it again, and replay once more.
    await procs.killWorker();
    await startWorker();
    await replay();
    await expectTwo("after worker restart and replay");
  } finally {
    await db.end();
    await procs.stopAll();
  }
});
