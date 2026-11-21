// Scratch migrate from empty through 0021 on the existing seats-d01 server.
import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import test, { after } from "node:test";
import { migrate } from "../src/index.ts";
import { type ScratchDatabase, createScratchDatabase, migrationsDir, ownerQuery, passwords } from "./support.ts";

const THROUGH = "0021_publication_producer_configuration";
let scratch: ScratchDatabase | undefined;

after(async () => {
  await scratch?.drop();
});

test("empty through 0021 applies storage19 and does not raise the missing-table exception", async () => {
  const only = (await readdir(migrationsDir))
    .filter((name) => name.endsWith(".sql"))
    .map((name) => name.replace(/\.sql$/, ""))
    .filter((version) => version <= THROUGH)
    .sort();
  assert.equal(only.includes("0019_messaging_storage19"), true);
  assert.equal(only.includes(THROUGH), true);
  assert.equal(only.some((version) => version > THROUGH), false);

  scratch = await createScratchDatabase("messaging_storage19");
  const applied = await migrate(scratch.ownerUrl, migrationsDir, await passwords(), only);
  assert.deepEqual(applied, only);

  const relations = await ownerQuery<{ message_intent: string | null; delivery_attempt: string | null }>(
    scratch.ownerUrl,
    `SELECT to_regclass('public.message_intent')::text AS message_intent,
            to_regclass('public.delivery_attempt')::text AS delivery_attempt`,
  );
  assert.notEqual(relations[0]?.message_intent ?? null, null);
  assert.notEqual(relations[0]?.delivery_attempt ?? null, null);

  const forced = await ownerQuery<{ relname: string; forced: boolean }>(
    scratch.ownerUrl,
    `SELECT c.relname, c.relforcerowsecurity AS forced
     FROM pg_catalog.pg_class c
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relname IN ('message_intent', 'delivery_attempt')
     ORDER BY c.relname`,
  );
  assert.deepEqual(forced, [
    { relname: "delivery_attempt", forced: true },
    { relname: "message_intent", forced: true },
  ]);

  const extras = await ownerQuery<{ prompt: string | null; inbound_message: string | null }>(
    scratch.ownerUrl,
    "SELECT to_regclass('public.prompt')::text AS prompt, to_regclass('public.inbound_message')::text AS inbound_message",
  );
  assert.equal(extras[0]?.prompt ?? null, null);
  assert.equal(extras[0]?.inbound_message ?? null, null);
});
