// Prior-schema upgrade: a database built from foundation candidate 4ce23c6's own 0001 bytes, holding
// synthetic rows, is upgraded by the current migrations. Rows are retained, the old bearer sessions
// stop existing, and the upgraded catalog is identical to a freshly migrated one.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import pg from "pg";
import { PgBoss } from "pg-boss";
import { getMigrations } from "better-auth/db/migration";
import { createAuth } from "../../../apps/api/src/bootstrap/auth.ts";
import { PGBOSS_SCHEMA, installJobQueue, migrate, relayOutbox } from "../src/index.ts";
import {
  type Fixture,
  type ScratchDatabase,
  createScratchDatabase,
  migrationsDir,
  ownerQuery,
  passwords,
  readFixture,
  seatsBts,
  seedWards,
} from "./support.ts";

const PRIOR_COMMIT = "4ce23c6bfda4431dbd03b06de990b072aaba3870";
const PRIOR_PATH = "Seats-Bts/packages/db/migrations/0001_foundation.sql";
const RETAINED = ["person", "tenant", "membership", "tenant_stream", "tenant_marker", "resource_commitment", "command_receipt", "domain_outbox"];
let prior: ScratchDatabase;
let fresh: ScratchDatabase;
let fixture: Fixture;
let priorSql = "";
let beforeRows: Record<string, unknown[]> = {};
let upgraded: string[] = [];

function git(...args: string[]): string {
  const result = spawnSync("git", ["-C", seatsBts, ...args], { encoding: "utf8", windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

async function snapshotRows(url: string): Promise<Record<string, unknown[]>> {
  const rows: Record<string, unknown[]> = {};
  for (const table of RETAINED) {
    rows[table] = await ownerQuery(url, `SELECT row_to_json(t)::text AS row FROM ${table} t ORDER BY row_to_json(t)::text`);
  }
  return rows;
}

async function catalog(url: string): Promise<unknown> {
  const q = (sql: string) => ownerQuery(url, sql);
  return {
    columns: await q(`SELECT table_schema, table_name, column_name, data_type, is_nullable, column_default
                      FROM information_schema.columns WHERE table_schema IN ('public', 'pgboss')
                      ORDER BY 1, 2, 3`),
    constraints: await q(`SELECT n.nspname, c.relname, k.conname, pg_get_constraintdef(k.oid) AS def
                          FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
                          WHERE n.nspname IN ('public', 'pgboss') ORDER BY 1, 2, 3`),
    indexes: await q(`SELECT schemaname, tablename, indexname, indexdef FROM pg_indexes
                      WHERE schemaname IN ('public', 'pgboss') ORDER BY 1, 2, 3`),
    rls: await q(`SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity FROM pg_class c
                  JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'r' ORDER BY 1`),
    policies: await q(`SELECT tablename, policyname, roles::text, cmd, qual, with_check FROM pg_policies ORDER BY 1, 2`),
    grants: await q(`SELECT grantee, table_schema, table_name, privilege_type FROM information_schema.role_table_grants
                     WHERE grantee IN ('seats_app', 'seats_worker') ORDER BY 1, 2, 3, 4`),
    columnGrants: await q(`SELECT grantee, table_name, column_name, privilege_type FROM information_schema.column_privileges
                           WHERE grantee IN ('seats_app', 'seats_worker') AND table_schema = 'public' ORDER BY 1, 2, 3, 4`),
    functions: await q(`SELECT n.nspname, p.proname, pg_get_function_identity_arguments(p.oid) AS args FROM pg_proc p
                        JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname IN ('public', 'pgboss') ORDER BY 1, 2, 3`),
    queues: await q(`SELECT name, policy FROM pgboss.queue ORDER BY 1`),
  };
}

before(async () => {
  fixture = await readFixture();
  priorSql = git("show", `${PRIOR_COMMIT}:${PRIOR_PATH}`);
  const priorDir = await mkdtemp(path.join(tmpdir(), "seats-prior-schema-"));
  await writeFile(path.join(priorDir, "0001_foundation.sql"), priorSql);

  prior = await createScratchDatabase("upgrade_prior");
  assert.deepEqual(await migrate(prior.ownerUrl, priorDir, await passwords()), ["0001_foundation"]);
  await seedWards(prior.ownerUrl, fixture, "2026-10-04T15:00:00.000Z");
  const write = (sql: string, params: unknown[] = []) => ownerQuery(prior.ownerUrl, sql, params);
  await write("UPDATE tenant_stream SET version = 2 WHERE tenant_id = $1", [fixture.tenant_id]);
  await write(
    `INSERT INTO tenant_marker (tenant_id, marker_id, label) VALUES
       ($1, '30000000-0000-4000-8000-0000000000a1', 'retained marker one'),
       ($1, '30000000-0000-4000-8000-0000000000a2', 'retained marker two')`,
    [fixture.tenant_id],
  );
  await write(
    `INSERT INTO resource_commitment (tenant_id, commitment_id, resource_kind, resource_id, during)
     VALUES ($1, '70000000-0000-4000-8000-0000000000a1', 'driver', $2, tstzrange('2026-10-04T14:00:00Z', '2026-10-04T15:00:00Z', '[)'))`,
    [fixture.tenant_id, fixture.resource_id],
  );
  await write(
    `INSERT INTO command_receipt (tenant_id, actor_id, command_id, payload_digest, result, committed_version, created_at)
     VALUES ($1, $2, '60000000-0000-4000-8000-0000000000a1', 'digest-a1', '{"family":"committed"}', 1, '2026-10-04T15:00:00Z')`,
    [fixture.tenant_id, fixture.actor_id],
  );
  await write(
    `INSERT INTO domain_outbox (tenant_id, outbox_id, command_id, intent, payload, created_at, handed_off_at) VALUES
       ($1, '80000000-0000-4000-8000-0000000000a1', '60000000-0000-4000-8000-0000000000a1', 'foundation.marker', '{"marker":"a1"}', '2026-10-04T15:00:00Z', '2026-10-04T15:00:05Z'),
       ($1, '80000000-0000-4000-8000-0000000000a2', '60000000-0000-4000-8000-0000000000a2', 'foundation.marker', '{"marker":"a2"}', '2026-10-04T15:01:00Z', NULL)`,
    [fixture.tenant_id],
  );
  await write(
    `INSERT INTO auth_session (session_id, person_id, tenant_id, token_hash, expires_at)
     VALUES ('50000000-0000-4000-8000-0000000000a1', $1, $2, 'legacy-token-hash', '2026-12-31T00:00:00Z')`,
    [fixture.actor_id, fixture.tenant_id],
  );
  beforeRows = await snapshotRows(prior.ownerUrl);

  upgraded = await migrate(prior.ownerUrl, migrationsDir, await passwords());
  await installJobQueue(prior.workerUrl);

  fresh = await createScratchDatabase("upgrade_fresh");
  await migrate(fresh.ownerUrl, migrationsDir, await passwords());
  await installJobQueue(fresh.workerUrl);
});

after(async () => {
  await prior?.drop();
  await fresh?.drop();
});

test("the current 0001 is byte-for-byte the 4ce23c6 schema, so both paths share it", async () => {
  const current = await readFile(path.join(migrationsDir, "0001_foundation.sql"), "utf8");
  const normalize = (text: string) => text.replace(/\r\n/g, "\n");
  assert.equal(normalize(current), normalize(priorSql));
  assert.ok(priorSql.includes("CREATE TABLE auth_session"));
});

test("upgrading the prior schema applies the current migrations and retains every row", async () => {
  assert.deepEqual(upgraded, ["0002_identity_worker", "0003_tenant_rls_authorize", "0004_people", "0005_identity_forced_rls", "0006_matching_calendar_core", "0007_confirmed_demand_core", "0008_supply_matching_core"]);
  assert.ok(beforeRows.tenant_marker!.length === 2 && beforeRows.domain_outbox!.length === 2);
  assert.deepEqual(await snapshotRows(prior.ownerUrl), beforeRows);
});

test("the old bearer-session table is gone after the upgrade", async () => {
  const rows = await ownerQuery<{ reg: string | null }>(prior.ownerUrl, "SELECT to_regclass('public.auth_session')::text AS reg");
  assert.equal(rows[0]?.reg, null);
});

test("the upgraded catalog equals a freshly migrated catalog", async () => {
  assert.deepEqual(await catalog(prior.ownerUrl), await catalog(fresh.ownerUrl));
});

test("the overlap constraint still holds on retained data after the upgrade", async () => {
  await assert.rejects(
    () =>
      ownerQuery(
        prior.ownerUrl,
        `INSERT INTO resource_commitment (tenant_id, commitment_id, resource_kind, resource_id, during)
         VALUES ($1, '70000000-0000-4000-8000-0000000000a2', 'driver', $2, tstzrange('2026-10-04T14:30:00Z', '2026-10-04T15:30:00Z', '[)'))`,
        [fixture.other_tenant_id, fixture.resource_id],
      ),
    (error: unknown) => (error as { code?: string }).code === "23P01",
  );
});

test("a retained unhanded outbox row relays exactly once after the upgrade", async () => {
  const pool = new pg.Pool({ connectionString: prior.workerUrl, max: 2 });
  const boss = new PgBoss({ connectionString: prior.workerUrl, schema: PGBOSS_SCHEMA, migrate: false, createSchema: false, supervise: false, schedule: false, max: 2 });
  boss.on("error", () => {});
  await boss.start();
  try {
    const first = await relayOutbox(pool, boss);
    assert.deepEqual(first, { handed: ["80000000-0000-4000-8000-0000000000a2"], unknownIntents: [] });
    assert.deepEqual(await relayOutbox(pool, boss), { handed: [], unknownIntents: [] });
    const jobs = await ownerQuery<{ id: string }>(prior.ownerUrl, "SELECT id::text FROM pgboss.job WHERE name = 'foundation.marker' ORDER BY id");
    assert.deepEqual(jobs.map((job) => job.id), ["80000000-0000-4000-8000-0000000000a2"]);
  } finally {
    await boss.stop({ graceful: false });
    await pool.end();
  }
});

test("control: the Better Auth drift check reports a column the schema lost", async () => {
  await ownerQuery(fresh.ownerUrl, "ALTER TABLE identity_user DROP COLUMN phone_number_verified");
  const pool = new pg.Pool({ connectionString: fresh.appUrl, max: 1 });
  try {
    const auth = createAuth({ pool, secret: "migration-test-secret-0123456789abcdef", publicOrigin: "http://127.0.0.1:3200", otp: { sendOtp: async () => {} }, secureCookies: false });
    const plan = await getMigrations(auth.options);
    assert.deepEqual(plan.toBeAdded.map((entry) => entry.table), ["identity_user"]);
  } finally {
    await pool.end();
  }
  // The same one-column loss must also break catalog equality, or that comparison proves nothing.
  assert.notDeepEqual(await catalog(prior.ownerUrl), await catalog(fresh.ownerUrl));
});
