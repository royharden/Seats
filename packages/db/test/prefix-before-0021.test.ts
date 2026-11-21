// Prefix of the migration chain that sorts before 0021_. Does not apply
// 0021_publication_producer_configuration.sql and does not create messaging storage.
import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import test, { after } from "node:test";
import { migrate } from "../src/index.ts";
import { type ScratchDatabase, createScratchDatabase, migrationsDir, ownerQuery, passwords } from "./support.ts";

const CUT = "0021_";
let scratch: ScratchDatabase | undefined;

function versionsBeforeCut(names: readonly string[]): string[] {
  return names
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .map((name) => name.replace(/\.sql$/, ""))
    .filter((version) => version < CUT);
}

after(async () => {
  await scratch?.drop();
});

test("migrations before 0021_ apply once on a scratch database and create messaging storage", async () => {
  const only = versionsBeforeCut(await readdir(migrationsDir));
  assert.ok(only.length > 0);
  assert.ok(only.every((version) => version < CUT));
  assert.equal(only.some((version) => version.startsWith(CUT)), false);

  scratch = await createScratchDatabase("prefix_before_0021");
  const creds = await passwords();
  const first = await migrate(scratch.ownerUrl, migrationsDir, creds, only);
  assert.deepEqual(first, only);
  process.stdout.write(`${JSON.stringify({ applied: first })}\n`);

  const recorded = await ownerQuery<{ version: string }>(scratch.ownerUrl, "SELECT version FROM schema_migrations ORDER BY version");
  assert.deepEqual(
    recorded.map((row) => row.version),
    [...only].sort(),
  );

  const second = await migrate(scratch.ownerUrl, migrationsDir, creds, only);
  assert.deepEqual(second, []);

  const absent = await ownerQuery<{ message_intent: string | null; delivery_attempt: string | null }>(
    scratch.ownerUrl,
    "SELECT to_regclass('public.message_intent')::text AS message_intent, to_regclass('public.delivery_attempt')::text AS delivery_attempt",
  );
  assert.notEqual(absent[0]?.message_intent ?? null, null);
  assert.notEqual(absent[0]?.delivery_attempt ?? null, null);
});
