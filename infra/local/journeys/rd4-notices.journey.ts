// RD-4 journey check: publication notices reach the local sink.
//
// *** UNRUN DRAFT. *** Written 21 Nov 2026 without a database, a stack or a sink. Nothing in
// this file has executed; expect to correct it on first contact with a real stack.
// *** THE SEED IS NOT WRITTEN. *** This check reads a seed manifest (RD4_SEED_JSON) describing
// rows that something else must have committed: RD-3's publication flow once merged, or a
// seed script still to be written. The manifest contract is at the bottom of this comment.
//
// Run (once a stack is up and seeded), from Seats-Bts with the pinned node:
//   $env:SEATS_STACK='seats-omni21-dl4'; $env:RD4_SEED_JSON='<path>'
//   node --import tsx --test infra/local/journeys/rd4-notices.journey.ts
// Without SEATS_STACK every test is skipped, so a unit sweep that picks this file up is inert.
//
// What it asserts (WORK-PACKAGES.md, RD-4):
//   1. the sink holds exactly one rendered, mock-labelled notice for the rider and one for the
//      driver of the publication, addressed to their synthetic numbers;
//   2. the recipient who stopped texts and the one whose membership ended got nothing;
//   3. replaying the same outbox rows adds no message (worker restart is a manual step, below);
//   4. no number outside the ride received anything.
//
// Seed manifest contract (what migrations 0014/0015/0017/0060-0062 require, per recipient):
//   - a domain_outbox row, intent 'messaging.dispatch', payload exactly mirroring its
//     dispatch_publication_notice row (0014 compares every field), not yet expired;
//   - dispatch_publication_notice.occurrence_revision = occurrence.revision = the proposal's
//     occurrence_revision (0017 and seats_publication_revision_open), purpose 'assignment',
//     plan_revision = occurrence.publication_revision, occurrence.status 'scheduled';
//   - dispatch_notice_subject / dispatch_notice_assignment rows, active assignment legs and people;
//   - people_profile for every subject and driver; exactly one current phone contact_point;
//   - text_consent 'given' for that phone (use 'stopped' for the stopped recipient);
//   - membership with the 'member' capability (remove it for the ended recipient);
//   - phones must be synthetic: +1555xxxxxxx or +1NXX55501xx (the worker refuses anything else);
//   - the database must be migrated with SEATS_ENV=local so the admission marker role exists.
import assert from "node:assert/strict";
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

interface SeededRecipient { personId: string; phone: string; outboxId: string }
interface Seed {
  tenantId: string;
  rider: SeededRecipient;
  driver: SeededRecipient;
  stopped: SeededRecipient;
  ended: SeededRecipient;
  /** Synthetic numbers of members who are not part of this ride. */
  outsiderPhones: string[];
}
interface SinkEntry { id: string; delivery: string; message: Record<string, unknown> }

const stack = process.env.SEATS_STACK;
const skip = stack ? false : "SEATS_STACK is not set; this journey needs a running, seeded stack";
const here = path.dirname(fileURLToPath(import.meta.url));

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
  return body.messages.filter(entry => entry.message.channel === "sms");
}
const to = (entries: SinkEntry[], phone: string) => entries.filter(entry => entry.message.to === phone);

test("RD-4: one mock notice each for rider and driver; none for stopped, ended or outsiders; replay adds none", { skip }, async () => {
  const env = await stackEnv();
  const seed = JSON.parse(await readFile(process.env.RD4_SEED_JSON ?? "", "utf8")) as Seed;
  const owner = `postgres://${env.POSTGRES_USER}:${env.POSTGRES_PASSWORD}@127.0.0.1:${env.POSTGRES_PORT}/${env.POSTGRES_DB}`;
  const worker = `postgres://seats_worker:${env.WORKER_PASSWORD ?? "seats_worker_local_fixture"}@127.0.0.1:${env.POSTGRES_PORT}/${env.POSTGRES_DB}`;
  const db = new pg.Client({ connectionString: owner });
  await db.connect();
  try {
    const marker = await db.query("SELECT 1 FROM pg_roles WHERE rolname='seats_local_mock_delivery'");
    assert.equal(marker.rowCount, 1, "database was not migrated with SEATS_ENV=local/test: mock delivery is not admitted");

    // 1. Wait for the running worker to relay and dispatch (relay loop is 2 s).
    const deadline = Date.now() + 60_000;
    let messages: SinkEntry[] = [];
    while (Date.now() < deadline) {
      messages = await sinkMessages(env.SINK_PORT!);
      if (to(messages, seed.rider.phone).length > 0 && to(messages, seed.driver.phone).length > 0) break;
      await delay(1000);
    }
    for (const recipient of [seed.rider, seed.driver]) {
      const mine = to(messages, recipient.phone);
      assert.equal(mine.length, 1, `expected exactly one notice to ${recipient.phone}`);
      assert.equal(mine[0]!.delivery, "mock");
      assert.equal(mine[0]!.message.delivery, "mock");
      assert.equal(typeof mine[0]!.message.body, "string");
      assert.ok(String(mine[0]!.message.body).length > 10, "notice body is rendered text");
      assert.doesNotMatch(String(mine[0]!.message.body), /\{\{|undefined|\[object/);
    }
    // Stored evidence: one accepted attempt per delivered source, intent marked accepted.
    const attempts = await db.query(
      `SELECT i.source_outbox_id::text AS source, a.state, a.provider_sid, i.state AS intent_state
         FROM delivery_attempt a JOIN message_intent i ON i.tenant_id=a.tenant_id AND i.intent_id=a.intent_id
        WHERE a.tenant_id=$1::uuid`, [seed.tenantId]);
    assert.deepEqual(attempts.rows.map(row => row.source).sort(), [seed.rider.outboxId, seed.driver.outboxId].sort());
    for (const row of attempts.rows) {
      assert.equal(row.state, "provider_accepted");
      assert.equal(row.intent_state, "provider_accepted");
      assert.ok(messages.some(entry => entry.id === row.provider_sid), "sink id is the recorded provider sid");
    }

    // 2 and 4. Give the withheld sources time to be consumed, then check nothing else arrived.
    await delay(8000);
    messages = await sinkMessages(env.SINK_PORT!);
    assert.equal(to(messages, seed.stopped.phone).length, 0, "stopped recipient received a notice");
    assert.equal(to(messages, seed.ended.phone).length, 0, "ended member received a notice");
    for (const phone of seed.outsiderPhones) assert.equal(to(messages, phone).length, 0, `outsider ${phone} received a notice`);
    const allowed = new Set([seed.rider.phone, seed.driver.phone]);
    assert.deepEqual(messages.filter(entry => !allowed.has(String(entry.message.to))), [], "a notice went to someone outside the ride");
    const before = messages.length;
    assert.equal(before, 2);

    // 3. Replay every seeded outbox row straight onto the queue the worker consumes.
    const boss = new (await loadPgBoss())({ connectionString: worker, schema: PGBOSS_SCHEMA, createSchema: false, migrate: false, supervise: false, schedule: false, max: 2 });
    await boss.start();
    try {
      for (const recipient of [seed.rider, seed.driver, seed.stopped, seed.ended]) {
        await boss.send("messaging.dispatch", { tenant_id: seed.tenantId, outbox_id: recipient.outboxId, command_id: recipient.outboxId, payload: {} });
      }
    } finally {
      await boss.stop({ graceful: false });
    }
    await delay(10_000);
    assert.equal((await sinkMessages(env.SINK_PORT!)).length, before, "replay added a message");
    const after = await db.query("SELECT count(*)::int AS n FROM delivery_attempt WHERE tenant_id=$1::uuid", [seed.tenantId]);
    assert.equal(after.rows[0].n, 2, "replay created another attempt");
    // NOT COVERED HERE: the worker-restart half of this bullet. This check does not drive
    // compose. Until it does, restart the worker service by hand and confirm the sink still
    // holds two messages and delivery_attempt still holds two rows.
  } finally {
    await db.end();
  }
});
