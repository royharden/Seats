// A raising migration rolls back without removing an earlier committed row.
// The reviewed prefix list is applied twice, and one person row stays.
import assert from "node:assert/strict";
import { mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { migrate } from "../src/index.ts";
import { type ScratchDatabase, createScratchDatabase, migrationsDir, ownerQuery, passwords } from "./support.ts";

const CUT = "0021_";
const PERSON = "11111111-1111-4111-8111-111111111111";
const scratches: ScratchDatabase[] = [];

function versionsBeforeCut(names: readonly string[]): string[] {
  return names
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .map((name) => name.replace(/\.sql$/, ""))
    .filter((version) => version < CUT);
}

after(async () => {
  for (const scratch of scratches) {
    await scratch.drop();
  }
});

test("a raising migration is not recorded and the earlier row remains", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "seats-prefix-rollback-"));
  await writeFile(
    path.join(dir, "0001_good.sql"),
    `CREATE TABLE schema_migrations (
       version text PRIMARY KEY,
       applied_at timestamptz NOT NULL DEFAULT clock_timestamp()
     );
     CREATE TABLE kept_row (
       id integer PRIMARY KEY,
       label text NOT NULL
     );
     INSERT INTO kept_row (id, label) VALUES (1, 'kept');
    `,
  );
  await writeFile(
    path.join(dir, "0002_raise.sql"),
    "DO $raise$ BEGIN RAISE EXCEPTION 'prefix rollback probe'; END $raise$;\n",
  );
  const scratch = await createScratchDatabase("prefix_rollback_raise");
  scratches.push(scratch);
  const creds = await passwords();
  await assert.rejects(
    () => migrate(scratch.ownerUrl, dir, creds, ["0001_good", "0002_raise"]),
    (error: unknown) => String(error).includes("prefix rollback probe"),
  );
  const versions = await ownerQuery<{ version: string }>(scratch.ownerUrl, "SELECT version FROM schema_migrations ORDER BY version");
  assert.deepEqual(
    versions.map((row) => row.version),
    ["0001_good"],
  );
  const rows = await ownerQuery<{ id: number; label: string }>(scratch.ownerUrl, "SELECT id, label FROM kept_row");
  assert.deepEqual(rows, [{ id: 1, label: "kept" }]);
});

test("a person row inserted after the prefix survives a second apply", async () => {
  const only = versionsBeforeCut(await readdir(migrationsDir));
  assert.ok(only.length > 0);
  assert.equal(only.some((version) => version.startsWith(CUT)), false);
  const scratch = await createScratchDatabase("prefix_rollback_person");
  scratches.push(scratch);
  const creds = await passwords();
  const first = await migrate(scratch.ownerUrl, migrationsDir, creds, only);
  assert.deepEqual(first, only);
  await ownerQuery(
    scratch.ownerUrl,
    "INSERT INTO person (person_id, display_name, created_at) VALUES ($1, 'Prefix keep', '2026-10-23T13:54:00Z')",
    [PERSON],
  );
  const second = await migrate(scratch.ownerUrl, migrationsDir, creds, only);
  assert.deepEqual(second, []);
  const people = await ownerQuery<{ person_id: string; display_name: string }>(
    scratch.ownerUrl,
    "SELECT person_id::text, display_name FROM person WHERE person_id = $1",
    [PERSON],
  );
  assert.deepEqual(people, [{ person_id: PERSON, display_name: "Prefix keep" }]);
  const versions = await ownerQuery<{ version: string }>(scratch.ownerUrl, "SELECT version FROM schema_migrations ORDER BY version");
  assert.deepEqual(
    versions.map((row) => row.version),
    [...only].sort(),
  );
  const absent = await ownerQuery<{ message_intent: string | null }>(
    scratch.ownerUrl,
    "SELECT to_regclass('public.message_intent')::text AS message_intent",
  );
  assert.notEqual(absent[0]?.message_intent ?? null, null);
});
