// One migrate of every numbered migration on a scratch database beside the stack's own (SEATS_STACK).
import assert from "node:assert/strict";
import test, { after } from "node:test";
import pg from "pg";
import { migrate } from "../src/index.ts";
import { type ScratchDatabase, createScratchDatabase, migrationsDir, passwords } from "./support.ts";

const REQUIRED = [
  "0019_messaging_storage19",
  "0021_publication_producer_configuration",
  "0023_matching_source_facts",
  "0027_driver_address_read_audit",
  "0028_entry_verify_provider_binding",
];

let scratch: ScratchDatabase | undefined;

after(async () => {
  await scratch?.drop();
});

test("an empty database migrates through 0019 to 0028 and forces messaging RLS", async () => {
  scratch = await createScratchDatabase("chain_0028");
  try {
    await migrate(scratch.ownerUrl, migrationsDir, await passwords());
  } catch (error) {
    const pgError = error as { code?: string; message?: string };
    const first = (pgError.message ?? String(error)).split(/\r?\n/)[0] ?? "";
    process.stderr.write(`SQLSTATE=${pgError.code ?? ""}\n${first}\n`);
    throw error;
  }
  const scratchClient = new pg.Client({ connectionString: scratch.ownerUrl });
  await scratchClient.connect();
  try {
    const recorded = await scratchClient.query<{ version: string }>("SELECT version FROM schema_migrations ORDER BY version");
    const names = recorded.rows.map((row) => row.version);
    for (const version of REQUIRED) {
      assert.equal(names.includes(version), true, version);
    }
    const forced = await scratchClient.query<{ relname: string; forced: boolean }>(
      `SELECT c.relname, c.relforcerowsecurity AS forced
       FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relname IN ('message_intent', 'delivery_attempt')
       ORDER BY c.relname`,
    );
    assert.deepEqual(forced.rows, [
      { relname: "delivery_attempt", forced: true },
      { relname: "message_intent", forced: true },
    ]);
  } finally {
    await scratchClient.end();
  }
});
