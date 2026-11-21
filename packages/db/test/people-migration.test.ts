// Migration 0004_people (WP-02, landed by D13 from the reviewed proposed-people.sql). Three scratch
// databases on the stack's own Postgres:
//   reviewed: migrations 0001-0003, then the reviewed SQL itself (git blob ae0c6b4, WP-02 f143569),
//             exactly as the WP-02 harness applied it before the migration existed;
//   upgraded: migrations 0001-0003 holding synthetic foundation rows, then the current migrations;
//   fresh:    every current migration from empty.
// The migration must be the reviewed SQL below its header, produce the same catalog as `reviewed`,
// retain every row on upgrade, and pass the shared FORCE-RLS catalog check with WP-02's tables.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test, { after, before } from "node:test";
import pg from "pg";
import { GLOBAL_IDENTITY_TABLES, assertWritableTablesForceRls, migrate } from "../src/index.ts";
import { type Fixture, type ScratchDatabase, createScratchDatabase, migrationsDir, ownerQuery, passwords, readFixture, seatsBts, seedWards } from "./support.ts";

const REVIEWED_BLOB = "ae0c6b4bd7484c18fb58a6250f621c77e199e631";
const THROUGH_0003 = ["0001_foundation", "0002_identity_worker", "0003_tenant_rls_authorize"];
const RETAINED = ["person", "tenant", "membership", "tenant_stream", "tenant_marker", "command_receipt", "domain_outbox"];
const WP02_TABLES = ["people_profile", "contact_point", "text_consent", "household", "household_member", "guardian_link", "invitation", "join_request", "enrollment_entry"];
let reviewed: ScratchDatabase;
let upgradedDb: ScratchDatabase;
let fresh: ScratchDatabase;
let fixture: Fixture;
let reviewedSql = "";
let beforeRows: Record<string, unknown[]> = {};
let upgraded: string[] = [];

function lines(text: string): string[] {
  return text.split(/\r?\n/);
}

async function snapshotRows(url: string): Promise<Record<string, unknown[]>> {
  const rows: Record<string, unknown[]> = {};
  for (const table of RETAINED) {
    rows[table] = await ownerQuery(url, `SELECT row_to_json(t)::text AS row FROM ${table} t ORDER BY row_to_json(t)::text`);
  }
  return rows;
}

// The public schema as seats_app and the definer functions see it, including function bodies,
// security mode, search_path and owner role attributes. Bodies are compared without carriage
// returns: Postgres keeps function source verbatim, and a Windows checkout's migration file has CRLF
// where the git blob has LF.
async function catalog(url: string): Promise<unknown> {
  const q = (sql: string) => ownerQuery(url, sql);
  return {
    columns: await q(`SELECT table_name, column_name, data_type, is_nullable, column_default
                      FROM information_schema.columns WHERE table_schema = 'public' ORDER BY 1, 2`),
    constraints: await q(`SELECT c.relname, k.conname, pg_get_constraintdef(k.oid) AS def
                          FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
                          WHERE n.nspname = 'public' ORDER BY 1, 2`),
    indexes: await q(`SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' ORDER BY 1, 2`),
    rls: await q(`SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity FROM pg_class c
                  JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'r' ORDER BY 1`),
    policies: await q(`SELECT tablename, policyname, permissive, roles::text, cmd, qual, with_check FROM pg_policies
                       WHERE schemaname = 'public' ORDER BY 1, 2`),
    grants: await q(`SELECT grantee, table_name, privilege_type FROM information_schema.role_table_grants
                     WHERE grantee IN ('seats_app', 'seats_worker', 'seats_authorizer') AND table_schema = 'public' ORDER BY 1, 2, 3`),
    columnGrants: await q(`SELECT grantee, table_name, column_name, privilege_type FROM information_schema.column_privileges
                           WHERE grantee IN ('seats_app', 'seats_worker', 'seats_authorizer') AND table_schema = 'public' ORDER BY 1, 2, 3, 4`),
    functions: await q(`SELECT p.proname, pg_get_function_identity_arguments(p.oid) AS args, p.prosecdef, p.proconfig::text AS config,
                               md5(replace(p.prosrc, chr(13), '')) AS body, r.rolsuper AS owner_super, r.rolbypassrls AS owner_bypass,
                               (SELECT coalesce(array_agg(g.grantee::regrole::text ORDER BY 1), '{}')::text
                                FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) g WHERE g.privilege_type = 'EXECUTE') AS executors
                        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace JOIN pg_roles r ON r.oid = p.proowner
                        WHERE n.nspname = 'public' ORDER BY 1, 2`),
    triggers: await q(`SELECT c.relname, t.tgname, pg_get_triggerdef(t.oid) AS def FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
                       JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND NOT t.tgisinternal ORDER BY 1, 2`),
  };
}

before(async () => {
  fixture = await readFixture();
  const shown = spawnSync("git", ["-C", seatsBts, "cat-file", "-p", REVIEWED_BLOB], { encoding: "utf8", windowsHide: true });
  assert.equal(shown.status, 0, shown.stderr);
  reviewedSql = shown.stdout;

  reviewed = await createScratchDatabase("people_reviewed");
  assert.deepEqual(await migrate(reviewed.ownerUrl, migrationsDir, await passwords(), THROUGH_0003), THROUGH_0003);
  const client = new pg.Client({ connectionString: reviewed.ownerUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(reviewedSql);
    await client.query("COMMIT");
  } finally {
    await client.end();
  }

  // Keep the frozen 0004 reference SQL above; add only the later core migrations.
  assert.deepEqual(await migrate(reviewed.ownerUrl, migrationsDir, await passwords(), ["0005_identity_forced_rls", "0006_matching_calendar_core", "0007_confirmed_demand_core", "0008_supply_matching_core"]), ["0005_identity_forced_rls", "0006_matching_calendar_core", "0007_confirmed_demand_core", "0008_supply_matching_core"]);

  upgradedDb = await createScratchDatabase("people_upgrade");
  assert.deepEqual(await migrate(upgradedDb.ownerUrl, migrationsDir, await passwords(), THROUGH_0003), THROUGH_0003);
  await seedWards(upgradedDb.ownerUrl, fixture, "2026-10-04T15:00:00.000Z");
  const write = (sql: string, params: unknown[] = []) => ownerQuery(upgradedDb.ownerUrl, sql, params);
  await write("UPDATE tenant_stream SET version = 3 WHERE tenant_id = $1", [fixture.tenant_id]);
  await write("INSERT INTO tenant_marker (tenant_id, marker_id, label) VALUES ($1, '30000000-0000-4000-8000-0000000000c1', 'retained before 0004')", [fixture.tenant_id]);
  await write(
    `INSERT INTO command_receipt (tenant_id, actor_id, command_id, payload_digest, result, committed_version, created_at)
     VALUES ($1, $2, '60000000-0000-4000-8000-0000000000c1', 'digest-c1', '{"family":"committed"}', 3, '2026-10-04T15:00:00Z')`,
    [fixture.tenant_id, fixture.actor_id],
  );
  await write(
    `INSERT INTO domain_outbox (tenant_id, outbox_id, command_id, intent, payload, created_at)
     VALUES ($1, '80000000-0000-4000-8000-0000000000c1', '60000000-0000-4000-8000-0000000000c1', 'foundation.marker', '{"marker":"c1"}', '2026-10-04T15:00:00Z')`,
    [fixture.tenant_id],
  );
  beforeRows = await snapshotRows(upgradedDb.ownerUrl);
  upgraded = await migrate(upgradedDb.ownerUrl, migrationsDir, await passwords());

  fresh = await createScratchDatabase("people_fresh");
  await migrate(fresh.ownerUrl, migrationsDir, await passwords());
});

after(async () => {
  await reviewed?.drop();
  await upgradedDb?.drop();
  await fresh?.drop();
});

test("0004_people is the reviewed WP-02 SQL byte for byte below its header", async () => {
  // what_bug_this_catches: a landed migration that drifted from what review RV0137 approved.
  const landed = lines(await readFile(path.join(migrationsDir, "0004_people.sql"), "utf8"));
  const original = lines(reviewedSql);
  assert.equal(original[0], "-- PLACEHOLDER seats-d02-schema");
  assert.equal(landed[0]?.startsWith("-- 0004 people:"), true);
  // The reviewed file's 10-line placeholder header is replaced by a 9-line one; the rest is identical.
  assert.deepEqual(landed.slice(9), original.slice(10));
});

test("migrations alone build the same schema as the reviewed SQL applied after 0003", async () => {
  // what_bug_this_catches: an ordering, ownership or grant difference between the reviewed file and
  // the numbered migration (functions compared by body, definer mode, search_path, owner and EXECUTE).
  assert.deepEqual(await catalog(fresh.ownerUrl), await catalog(reviewed.ownerUrl));
});

test("an upgrade from 0003 applies 0004 through 0008 and retains every foundation row", async () => {
  // what_bug_this_catches: a migration that rewrites or drops foundation data on a kept volume.
  assert.deepEqual(upgraded, ["0004_people", "0005_identity_forced_rls", "0006_matching_calendar_core", "0007_confirmed_demand_core", "0008_supply_matching_core"]);
  assert.deepEqual(await snapshotRows(upgradedDb.ownerUrl), beforeRows);
  assert.deepEqual(await catalog(upgradedDb.ownerUrl), await catalog(fresh.ownerUrl));
  assert.deepEqual(await migrate(upgradedDb.ownerUrl, migrationsDir, await passwords()), []);
});

test("the shared FORCE-RLS catalog check passes with WP-02's tables", async () => {
  // what_bug_this_catches: a WP-02 table seats_app can write without forced tenant RLS.
  const audit = await assertWritableTablesForceRls(fresh.ownerUrl, { allowGlobal: GLOBAL_IDENTITY_TABLES });
  for (const table of WP02_TABLES) {
    assert.ok(audit.writable.includes(table), `${table} audited as writable`);
  }
  assert.deepEqual(audit.findings, []);
});
