// Prefix catalog on the claimed SEATS/d111-int16 lane. Applies only migrations
// that sort before 0021_. Opens no other Postgres and edits no migration SQL.
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { auditWritableTablesRls, migrate } from "../src/index.ts";

const CUT = "0021_";
const FORBIDDEN_PORTS = new Set([5501, 20178, 20179, 55490, 5433]);
const LEDGER = path.join(process.env.AGENT_PORTS_HOME ?? "C:\\agent-ports", "instances", "seats--d111-int16.json");
const OWNER_PASSWORD = "d111_int16_local_fixture";
const APP_PASSWORD = "d111_int16_app_fixture";
const WORKER_PASSWORD = "d111_int16_worker_fixture";
const SCRATCH = "seats_scratch_prefix_rls";

let scratchUrl: string | undefined;
let adminUrl: string | undefined;

function versionsBeforeCut(names: readonly string[]): string[] {
  return names
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .map((name) => name.replace(/\.sql$/, ""))
    .filter((version) => version < CUT);
}

async function lane(): Promise<{ port: number; ownerUrl: string }> {
  const record = JSON.parse(await readFile(LEDGER, "utf8")) as { bind?: string; ports?: { postgres?: number } };
  const port = record.ports?.postgres;
  if (record.bind !== "127.0.0.1" || port === undefined || FORBIDDEN_PORTS.has(port)) {
    throw new Error(`d111-int16 is not a loopback lane outside the protected ports (${port})`);
  }
  const ownerUrl = `postgres://seats_owner:${OWNER_PASSWORD}@127.0.0.1:${port}/postgres`;
  return { port, ownerUrl };
}

async function query<T extends pg.QueryResultRow>(url: string, sql: string, params: unknown[] = []): Promise<T[]> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return (await client.query<T>(sql, params)).rows;
  } finally {
    await client.end();
  }
}

after(async () => {
  if (!adminUrl) return;
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    await client.query(`DROP DATABASE IF EXISTS ${SCRATCH} WITH (FORCE)`);
  } finally {
    await client.end();
  }
});

test("prefix migrations on d111-int16 audit seats_app and do not create messaging storage", async () => {
  // what_bug_this_catches: applying 0021 or auditing a database that already has the missing messaging tables.
  const claimed = await lane();
  adminUrl = claimed.ownerUrl;
  const migrationsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "migrations");
  let ready = false;
  for (let attempt = 0; attempt < 30 && !ready; attempt += 1) {
    try {
      await query(adminUrl, "SELECT 1");
      ready = true;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
  assert.equal(ready, true, "claimed postgres did not accept a connection");
  const only = versionsBeforeCut(await readdir(migrationsDir));
  assert.ok(only.length > 0);
  assert.equal(only.some((version) => version >= CUT), false);

  await query(adminUrl, `DROP DATABASE IF EXISTS ${SCRATCH} WITH (FORCE)`);
  await query(adminUrl, `CREATE DATABASE ${SCRATCH}`);
  scratchUrl = adminUrl.replace(/\/postgres$/, `/${SCRATCH}`);
  const applied = await migrate(scratchUrl, migrationsDir, { app: APP_PASSWORD, worker: WORKER_PASSWORD }, only);
  assert.deepEqual(applied, only);

  const recorded = await query<{ version: string }>(scratchUrl, "SELECT version FROM schema_migrations ORDER BY version");
  assert.deepEqual(recorded.map((row) => row.version), [...only].sort());
  assert.equal(recorded.some((row) => row.version >= CUT), false);

  const present = await query<{ message_intent: string | null; delivery_attempt: string | null }>(
    scratchUrl,
    "SELECT to_regclass('public.message_intent') AS message_intent, to_regclass('public.delivery_attempt') AS delivery_attempt",
  );
  assert.notEqual(present[0]?.message_intent ?? null, null);
  assert.notEqual(present[0]?.delivery_attempt ?? null, null);

  const audit = await auditWritableTablesRls(scratchUrl, { role: "seats_app" });
  const writable = new Set(audit.writable);
  const withoutForcedWardRls = audit.findings.filter((finding) => writable.has(finding.table));
  process.stdout.write(`${JSON.stringify({
    port: claimed.port,
    applied,
    writable: audit.writable,
    withoutForcedWardRls,
  })}\n`);
  assert.equal(withoutForcedWardRls.some((finding) => finding.table === "message_intent" || finding.table === "delivery_attempt"), false);
});
