// WP-06 final states: a publication notice that can never be sent as stored (here the catalogue
// refuses the rider's notice because the driver's given name holds a digit) ends in a final state
// in the claim transaction (migration 0065). It is not sent, its queue job completes instead of
// retrying for ever, and the other notices of the publication are delivered as usual.
//
//   SEATS_STACK=<stack> node --import tsx --test infra/local/journeys/wp06-final-states.journey.ts
//
// Fresh, migrated (SEATS_ENV=local) stack database; host processes; seeded publication; mock delivery.
import assert from "node:assert/strict";
import test from "node:test";
import pg from "pg";
import { PGBOSS_SCHEMA } from "../../../packages/db/src/queues.ts";
import { seedPublication, sinkMessages, skip, stackEnv, stackProcesses, to, until, zoneWhereQuiet } from "./rd4-stack.ts";

test("WP-06: an unsendable notice ends expired_undelivered and is not retried; the others are delivered", { skip, timeout: 300_000 }, async () => {
  const env = await stackEnv();
  const procs = stackProcesses(env);
  const db = new pg.Client({ connectionString: `postgres://${env.POSTGRES_USER}:${env.POSTGRES_PASSWORD}@127.0.0.1:${env.POSTGRES_PORT}/${env.POSTGRES_DB}` });
  await db.connect();
  try {
    const seed = await seedPublication(db, procs.publicBaseUrl, zoneWhereQuiet(false));
    // The stored notice and its outbox must describe the same publication. Give both
    // the same unrenderable name so the real worker reaches the terminal claim.
    const changed = await db.query(`WITH changed_notice AS (
      UPDATE dispatch_publication_notice SET params = jsonb_set(params, '{driverFirstName}', '"Dario2"')
      WHERE outbox_id = $1::uuid RETURNING tenant_id, outbox_id, params
    )
    UPDATE domain_outbox b SET payload = jsonb_set(b.payload, '{params}', n.params)
    FROM changed_notice n WHERE b.tenant_id = n.tenant_id AND b.outbox_id = n.outbox_id`, [seed.rider.outboxId]);
    assert.equal(changed.rowCount, 1);

    await procs.startSink();
    await procs.startWorker();
    await until("driver's notice in the sink", async () => to(await sinkMessages(procs.sinkPort), seed.driver.phone).length === 1, 90_000, procs.workerLog);

    const riderState = async () => (await db.query(`SELECT i.state, a.state AS attempt_state, a.request_witness IS NULL AS unwitnessed
      FROM message_intent i LEFT JOIN delivery_attempt a ON a.tenant_id = i.tenant_id AND a.intent_id = i.intent_id
      WHERE i.source_outbox_id = $1::uuid`, [seed.rider.outboxId])).rows;
    await until("rider's notice ended", async () => (await riderState())[0]?.state === "expired_undelivered", 90_000, procs.workerLog);
    assert.deepEqual(await riderState(), [{ state: "expired_undelivered", attempt_state: "not_submitted", unwitnessed: true }]);

    const job = async () => (await db.query(`SELECT state, retry_count FROM ${PGBOSS_SCHEMA}.job
      WHERE name = 'messaging.dispatch' AND data->>'outbox_id' = $1`, [seed.rider.outboxId])).rows;
    await until("rider's queue job completed", async () => (await job()).some(row => row.state === "completed"), 30_000, procs.workerLog);
    assert.ok((await job()).every(row => row.retry_count === 0), `the job was not retried: ${JSON.stringify(await job())}`);
    assert.ok(await procs.logged("publication-notice-ended", seed.rider.outboxId));

    // Nothing more arrives: the rider gets nothing, the driver exactly one notice.
    await until("three sendable notices delivered", async () => {
      const messages = await sinkMessages(procs.sinkPort);
      return [seed.driver, seed.stopped, seed.ended].every(recipient => to(messages, recipient.phone).length === 1);
    }, 60_000, procs.workerLog);
    const messages = await sinkMessages(procs.sinkPort);
    assert.equal(to(messages, seed.rider.phone).length, 0, "the unsendable notice was never submitted");
    for (const recipient of [seed.driver, seed.stopped, seed.ended]) {
      assert.equal(to(messages, recipient.phone).length, 1);
    }
    assert.equal(messages.length, 3, "every other consenting member receives exactly one notice");
    assert.equal((await riderState())[0]?.state, "expired_undelivered", "a final state stays final");
  } finally {
    await db.end();
    await procs.stopAll();
  }
});
