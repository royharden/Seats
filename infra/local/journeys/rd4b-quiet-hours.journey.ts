// RD-4b journey check: a notice due in quiet hours is held and released at the stored time;
// a STOP during the hold cancels it.
//
// Kind of check: the same as rd4-notices.journey.ts. Real PostgreSQL (migrated with
// SEATS_ENV=local), the real worker entry and the real sink as HOST PROCESSES started here, and
// a SEEDED committed publication (rd4-stack.ts).
// One thing is arranged by the check: the ward's timezone is a fixed UTC offset chosen so that
// the ward's local time is 07:28 or 07:29 right now, inside quiet hours (21:00-07:30 ward time,
// packages/sms/src/quiet.ts) with the end of quiet 30 to 90 seconds away. No clock is faked, no
// stored time is rewritten and the rule is not shortened; the check waits for the real release.
//
// Run from Seats-Bts with the pinned node, on a FRESH migrated database with nothing listening
// on the stack's sink port:
//   $env:SEATS_STACK='seats-omni21-dl4'
//   node --import tsx --test infra/local/journeys/rd4b-quiet-hours.journey.ts
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { isQuiet, nextQuietOpening } from "../../../packages/sms/src/quiet.ts";
import { WITNESS_KEY, host, seedPublication, sinkMessages, skip, stack, stackEnv, stop, to, until, type SinkEntry } from "./rd4-stack.ts";

/** A UTC-offset zone whose local time is now 07:28 or 07:29, so quiet hours end in 30-90 s. */
function zoneAboutToOpen(now: Date): string {
  let offset = 7 * 60 + (now.getUTCSeconds() < 30 ? 29 : 28) - (now.getUTCHours() * 60 + now.getUTCMinutes());
  if (offset > 720) offset -= 1440;
  if (offset <= -720) offset += 1440;
  const size = Math.abs(offset);
  return `${offset < 0 ? "-" : "+"}${String(Math.floor(size / 60)).padStart(2, "0")}:${String(size % 60).padStart(2, "0")}`;
}

test("RD-4b: notices due in quiet hours are held, released at the stored time across a worker restart, and cancelled by a STOP", { skip, timeout: 300_000 }, async () => {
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
  const intents = async () => (await db.query(`SELECT i.source_outbox_id::text AS source, i.state, i.due_at,
    (SELECT count(*)::int FROM delivery_attempt a WHERE a.tenant_id=i.tenant_id AND a.intent_id=i.intent_id) AS attempts FROM message_intent i`)).rows as
    { source: string; state: string; due_at: Date | null; attempts: number }[];
  await db.connect();
  try {
    assert.equal((await db.query("SELECT count(*)::int AS n FROM domain_outbox")).rows[0].n, 0, "run on a fresh database");
    sink = host("infra/local/src/sink.ts", { SINK_LABEL: stack!, SINK_LISTEN_HOST: "127.0.0.1", SINK_LISTEN_PORT: sinkPort }, sinkLog);
    await until("sink listening", () => sinkLog.some(line => line.includes('"service":"sink"')), 20_000, sinkLog);

    // A ward where it is night now. All four recipients are consenting members.
    const zone = zoneAboutToOpen(new Date());
    assert.equal(isQuiet(new Date(), zone), true);
    const opening = nextQuietOpening(new Date(), zone).getTime();
    const seed = await seedPublication(db, publicBaseUrl, zone);
    const recipients = [seed.driver, seed.rider, seed.stopped, seed.ended];
    await startWorker();

    // 1. Held: four intents in held_quiet with the ward's next 07:30 stored, nothing attempted, nothing sent.
    let rows = await intents();
    await until("four notices held", async () => { rows = await intents(); return rows.filter(row => row.state === "held_quiet").length === 4; }, 60_000, workerLog);
    for (const row of rows) {
      assert.equal(row.due_at?.getTime(), opening, "stored release time is the ward's next 07:30");
      assert.equal(row.attempts, 0);
    }
    await delay(4000); // two release-loop periods
    assert.deepEqual(await sinkMessages(sinkPort), [], "a held notice reached the sink");
    assert.equal((await db.query("SELECT count(*)::int AS n FROM delivery_attempt")).rows[0].n, 0);

    // 2. During the hold: the worker is killed, and one rider stops texts (the STOP ingress statement).
    await stop(worker);
    const stopped = await db.query(`UPDATE text_consent SET state='stopped',route='stop',recorded_at=clock_timestamp(),recorded_by=$2::uuid
      WHERE tenant_id=$1::uuid AND person_id=$2::uuid AND phone=$3 AND state='given'`, [seed.tenantId, seed.stopped.personId, seed.stopped.phone]);
    assert.equal(stopped.rowCount, 1);
    const ended = await db.query(`UPDATE membership SET capabilities=array_remove(capabilities,'member'),revision=revision+1
      WHERE tenant_id=$1::uuid AND person_id=$2::uuid AND 'member'=ANY(capabilities)`, [seed.tenantId, seed.ended.personId]);
    assert.equal(ended.rowCount, 1);

    // 3. A new worker starts, still inside the hold. It knows the stored time only from the database.
    const releaseAt = opening;
    assert.ok(Date.now() < releaseAt - 8000, "the hold ended before the restart could be shown; run again");
    await startWorker();
    await until("three seconds before the stored time", () => Date.now() >= releaseAt - 3000, 120_000);
    assert.deepEqual(await sinkMessages(sinkPort), [], "a notice was released before its stored time");
    assert.equal((await intents()).filter(row => row.state === "held_quiet").length, 4, "still held just before the stored time");

    // 4. Released: the driver and the consenting rider get one notice each, at or after the stored time.
    let messages: SinkEntry[] = [];
    const delivered = [seed.driver, seed.rider];
    await until("two notices released", async () => {
      messages = await sinkMessages(sinkPort);
      return delivered.every(recipient => to(messages, recipient.phone).length > 0);
    }, 40_000, workerLog);
    await delay(6000);
    messages = await sinkMessages(sinkPort);
    assert.equal(messages.length, 2, "exactly two notices");
    for (const recipient of delivered) {
      const mine = to(messages, recipient.phone);
      assert.equal(mine.length, 1, `exactly one notice to ${recipient.phone}`);
      assert.equal(mine[0]!.message.delivery, "mock");
      assert.ok(Date.parse(String(mine[0]!.received_at)) >= releaseAt, "received at or after the stored time");
    }
    // The STOP during the hold cancelled that notice: nothing sent, no attempt, a final state.
    assert.equal(to(messages, seed.stopped.phone).length, 0, "the rider who stopped during the hold received a notice");
    rows = await intents();
    const state = (source: string) => rows.find(row => row.source === source);
    assert.equal(state(seed.stopped.outboxId)?.state, "suppressed_opt_out");
    assert.equal(state(seed.stopped.outboxId)?.attempts, 0);
    // The rider whose membership ended during the hold: nothing sent, and the row left the hold.
    assert.equal(to(messages, seed.ended.phone).length, 0, "the rider whose membership ended during the hold received a notice");
    assert.equal(state(seed.ended.outboxId)?.state, "expired_undelivered");
    assert.equal(state(seed.ended.outboxId)?.attempts, 0);
    assert.equal(rows.some(row => row.state === "held_quiet"), false, "a row is still held after its stored time");
    for (const recipient of delivered) {
      assert.equal(state(recipient.outboxId)?.state, "provider_accepted");
      assert.equal(state(recipient.outboxId)?.attempts, 1);
    }
    assert.equal(recipients.length, rows.length);
    for (const phone of seed.outsiderPhones) assert.equal(to(messages, phone).length, 0);
  } finally {
    await db.end();
    await stop(worker);
    await stop(sink);
  }
});
