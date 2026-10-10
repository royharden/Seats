// Application outbox -> pg-boss handoff on real PostgreSQL. A rolled-back command leaves no outbox
// row and no job; a failed relay transaction leaves no job and the intent still pending; a
// committed relay creates exactly one job whose id is the outbox id, consumable by the worker role.
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import pg from "pg";
import { PgBoss } from "pg-boss";
import { applyFoundationCommand } from "@seats/commands";
import { fixedClock } from "@seats/shared";
import { PGBOSS_SCHEMA, installJobQueue, migrate, relayOutbox, setTransactionContext, withTransaction } from "../src/index.ts";
import {
  type Fixture,
  type ScratchDatabase,
  createScratchDatabase,
  migrationsDir,
  ownerQuery,
  passwords,
  readFixture,
  seedWards,
} from "./support.ts";

const clock = fixedClock("2026-10-11T15:00:00.000Z");
let db: ScratchDatabase;
let fixture: Fixture;
let appPool: pg.Pool;
let workerPool: pg.Pool;
let boss: PgBoss;

const jobCount = async () =>
  Number((await ownerQuery<{ n: string }>(db.ownerUrl, "SELECT count(*)::text AS n FROM pgboss.job"))[0]?.n);

before(async () => {
  db = await createScratchDatabase("outbox");
  fixture = await readFixture();
  await migrate(db.ownerUrl, migrationsDir, await passwords());
  await installJobQueue(db.workerUrl);
  await seedWards(db.ownerUrl, fixture, clock.now().toISOString());
  appPool = new pg.Pool({ connectionString: db.appUrl, max: 2 });
  workerPool = new pg.Pool({ connectionString: db.workerUrl, max: 2 });
  boss = new PgBoss({ connectionString: db.workerUrl, schema: PGBOSS_SCHEMA, migrate: false, createSchema: false, supervise: false, schedule: false, max: 2 });
  boss.on("error", () => {});
  await boss.start();
});

after(async () => {
  await boss?.stop({ graceful: false });
  await appPool?.end();
  await workerPool?.end();
  await db?.drop();
});

function command(tenantId: string, actorId: string, commandId: string, version: number, markerId: string) {
  const authorized = { tenantId, actorId, capabilities: ["member"] };
  return withTransaction(appPool, async (tx) => {
    await setTransactionContext(tx, authorized);
    return applyFoundationCommand(
      tx,
      authorized,
      { command_id: commandId, expected_version: version, tenant_context: tenantId, payload: { marker_id: markerId, label: "outbox", intent: "foundation.marker" } },
      clock,
    );
  });
}

test("a rolled-back command leaves no outbox row and the relay makes no job", async () => {
  await assert.rejects(() =>
    withTransaction(appPool, async (tx) => {
      const authorized = { tenantId: fixture.tenant_id, actorId: fixture.actor_id, capabilities: ["member"] };
      await setTransactionContext(tx, authorized);
      const result = await applyFoundationCommand(
        tx,
        authorized,
        { command_id: "60000000-0000-4000-8000-0000000000b1", expected_version: 0, tenant_context: fixture.tenant_id, payload: { marker_id: "30000000-0000-4000-8000-0000000000b1", label: "rolls back", intent: "foundation.marker" } },
        clock,
      );
      assert.equal(result.family, "committed");
      throw new Error("forced rollback after the command wrote its outbox intent");
    }),
  );
  const outbox = await ownerQuery<{ n: string }>(db.ownerUrl, "SELECT count(*)::text AS n FROM domain_outbox");
  assert.equal(outbox[0]?.n, "0");
  assert.deepEqual(await relayOutbox(workerPool, boss), { handed: [], unknownIntents: [] });
  assert.equal(await jobCount(), 0);
});

test("a relay transaction that fails after sending leaves no job and the intent pending", async () => {
  const committed = await command(fixture.tenant_id, fixture.actor_id, "60000000-0000-4000-8000-0000000000b2", 0, "30000000-0000-4000-8000-0000000000b2");
  assert.equal(committed.family, "committed");
  await assert.rejects(
    () =>
      relayOutbox(workerPool, boss, {
        afterSend: async () => {
          throw new Error("crash between job insert and handoff mark");
        },
      }),
    /crash between/,
  );
  assert.equal(await jobCount(), 0);
  const pending = await ownerQuery<{ n: string }>(db.ownerUrl, "SELECT count(*)::text AS n FROM domain_outbox WHERE handed_off_at IS NULL");
  assert.equal(pending[0]?.n, "1");
});

test("a committed relay hands each ward's intent to exactly one job with the outbox id", async () => {
  const other = await command(fixture.other_tenant_id, fixture.other_actor_id, "60000000-0000-4000-8000-0000000000b3", 0, "30000000-0000-4000-8000-0000000000b3");
  assert.equal(other.family, "committed");
  const ids = (await ownerQuery<{ outbox_id: string }>(db.ownerUrl, "SELECT outbox_id::text FROM domain_outbox ORDER BY created_at, outbox_id")).map((row) => row.outbox_id);
  assert.equal(ids.length, 2);
  const first = await relayOutbox(workerPool, boss);
  assert.deepEqual([...first.handed].sort(), [...ids].sort());
  assert.deepEqual(await relayOutbox(workerPool, boss), { handed: [], unknownIntents: [] });
  const jobs = await ownerQuery<{ id: string; name: string }>(db.ownerUrl, "SELECT id::text, name FROM pgboss.job ORDER BY id");
  assert.deepEqual(jobs.map((job) => job.id), [...ids].sort());
  assert.ok(jobs.every((job) => job.name === "foundation.marker"));
  const unhanded = await ownerQuery<{ n: string }>(db.ownerUrl, "SELECT count(*)::text AS n FROM domain_outbox WHERE handed_off_at IS NULL");
  assert.equal(unhanded[0]?.n, "0");
});

test("the worker role fetches the relayed job with its ward and outbox identity", async () => {
  const fetched = await boss.fetch<{ tenant_id: string; outbox_id: string }>("foundation.marker", { batchSize: 10 });
  assert.equal(fetched.length, 2);
  const tenants = fetched.map((job) => job.data.tenant_id).sort();
  assert.deepEqual(tenants, [fixture.tenant_id, fixture.other_tenant_id].sort());
  for (const job of fetched) {
    assert.equal(job.id, job.data.outbox_id);
  }
  await boss.complete("foundation.marker", fetched.map((job) => job.id));
});

test("an intent with no queue stays pending and is reported, never dropped", async () => {
  await ownerQuery(
    db.ownerUrl,
    `INSERT INTO domain_outbox (tenant_id, outbox_id, command_id, intent, payload, created_at)
     VALUES ($1, '80000000-0000-4000-8000-0000000000b9', '60000000-0000-4000-8000-0000000000b9', 'unknown.intent', '{}', now())`,
    [fixture.tenant_id],
  );
  const result = await relayOutbox(workerPool, boss);
  assert.deepEqual(result, { handed: [], unknownIntents: ["80000000-0000-4000-8000-0000000000b9"] });
  const still = await ownerQuery<{ handed: string | null }>(db.ownerUrl, "SELECT handed_off_at::text AS handed FROM domain_outbox WHERE intent = 'unknown.intent'");
  assert.equal(still[0]?.handed, null);
  const jobs = await ownerQuery<{ n: string }>(db.ownerUrl, "SELECT count(*)::text AS n FROM pgboss.job WHERE name = 'unknown.intent'");
  assert.equal(jobs[0]?.n, "0");
});

test("pending intents with no queue never starve routable intents (head of line)", async () => {
  // what_bug_this_catches: unknown intents filling the relay batch so valid ones never move (review F8).
  for (let index = 0; index < 60; index += 1) {
    await ownerQuery(
      db.ownerUrl,
      `INSERT INTO domain_outbox (tenant_id, outbox_id, command_id, intent, payload, created_at)
       VALUES ($1, gen_random_uuid(), gen_random_uuid(), 'unknown.intent', '{}', '2026-10-01T00:00:00Z')`,
      [fixture.tenant_id],
    );
  }
  const committed = await command(fixture.tenant_id, fixture.actor_id, "60000000-0000-4000-8000-0000000000c1", 1, "30000000-0000-4000-8000-0000000000c1");
  assert.equal(committed.family, "committed");
  const result = await relayOutbox(workerPool, boss, { limit: 50 });
  assert.equal(result.handed.length, 1);
  assert.equal(result.unknownIntents.length, 50);
  const pendingUnknown = await ownerQuery<{ n: string }>(db.ownerUrl, "SELECT count(*)::text AS n FROM domain_outbox WHERE intent = 'unknown.intent' AND handed_off_at IS NULL");
  assert.equal(pendingUnknown[0]?.n, "61");
});
