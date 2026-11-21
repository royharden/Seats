// One scratch migrate on the D106 claimed lane. Does not use port 5501.
import assert from "node:assert/strict";
import test, { after } from "node:test";
import pg from "pg";
import { migrate } from "../src/index.ts";
import { migrationsDir } from "./support.ts";

const SCRATCH = "seats_d106_chain_scratch";
const REQUIRED = [
  "0019_messaging_storage19",
  "0021_publication_producer_configuration",
  "0023_matching_source_facts",
  "0027_driver_address_read_audit",
  "0028_entry_verify_provider_binding",
];
const FORBIDDEN = new Set([5501, 20178, 20179, 55490]);

function ownerUrl(): URL {
  const raw = process.env.D106_OWNER_URL;
  assert.equal(typeof raw, "string", "D106_OWNER_URL is required");
  const url = new URL(raw ?? "");
  const port = Number(url.port);
  assert.equal(FORBIDDEN.has(port), false, `refusing port ${port}`);
  assert.equal(url.hostname, "127.0.0.1");
  return url;
}

let admin: pg.Client | undefined;

after(async () => {
  if (!admin) return;
  await admin.query(`DROP DATABASE IF EXISTS ${SCRATCH} WITH (FORCE)`);
  await admin.end();
});

test("empty migrate on the claimed lane records 0019 through 0028 and forces messaging RLS", async () => {
  const url = ownerUrl();
  admin = new pg.Client({ connectionString: url.toString() });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${SCRATCH} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${SCRATCH}`);
  const scratch = new URL(url.toString());
  scratch.pathname = `/${SCRATCH}`;
  try {
    await migrate(scratch.toString(), migrationsDir, { app: "d106-scratch-app", worker: "d106-scratch-worker" });
  } catch (error) {
    const pgError = error as { code?: string; message?: string };
    const first = (pgError.message ?? String(error)).split(/\r?\n/)[0] ?? "";
    process.stderr.write(`SQLSTATE=${pgError.code ?? ""}\n${first}\n`);
    throw error;
  }
  const scratchClient = new pg.Client({ connectionString: scratch.toString() });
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
