// Prefix catalog on a scratch database beside the stack's own (SEATS_STACK). Applies only
// migrations that sort before 0021_ and edits no migration SQL.
import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import test, { after } from "node:test";
import pg from "pg";
import { auditWritableTablesRls, migrate } from "../src/index.ts";
import { type ScratchDatabase, createScratchDatabase, migrationsDir, passwords } from "./support.ts";

const CUT = "0021_";

let scratch: ScratchDatabase | undefined;

function versionsBeforeCut(names: readonly string[]): string[] {
  return names
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .map((name) => name.replace(/\.sql$/, ""))
    .filter((version) => version < CUT);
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
  await scratch?.drop();
});

test("prefix migrations audit seats_app and do not create messaging storage", async () => {
  // what_bug_this_catches: applying 0021 or auditing a database that already has the missing messaging tables.
  scratch = await createScratchDatabase("prefix_rls");
  const scratchUrl = scratch.ownerUrl;
  const only = versionsBeforeCut(await readdir(migrationsDir));
  assert.ok(only.length > 0);
  assert.equal(only.some((version) => version >= CUT), false);

  const applied = await migrate(scratchUrl, migrationsDir, await passwords(), only);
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
    database: scratch.name,
    applied,
    writable: audit.writable,
    withoutForcedWardRls,
  })}\n`);
  assert.equal(withoutForcedWardRls.some((finding) => finding.table === "message_intent" || finding.table === "delivery_attempt"), false);
});
