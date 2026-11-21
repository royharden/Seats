// Static inventory of packages/db/migrations. Opens no database connection.
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const migrationsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "migrations");

const EXPECTED = [
  "0001_foundation.sql",
  "0002_identity_worker.sql",
  "0003_tenant_rls_authorize.sql",
  "0004_people.sql",
  "0005_identity_forced_rls.sql",
  "0006_matching_calendar_core.sql",
  "0007_confirmed_demand_core.sql",
  "0008_supply_matching_core.sql",
  "0009_auth_readiness_core.sql",
  "0010_calendar_occurrence_kinds.sql",
  "0011_account_entry_rate.sql",
  "0012_supply_leg_occupancy.sql",
  "0013_driver_publication_storage.sql",
  "0014_publication_worker_scope.sql",
  "0015_publication_worker_data.sql",
  "0016_driver_progress_observation.sql",
  "0017_publication_notice_witness.sql",
  "0018_publication_timing_policy.sql",
  "0019_messaging_storage19.sql",
  "0021_publication_producer_configuration.sql",
  "0023_matching_source_facts.sql",
  "0027_driver_address_read_audit.sql",
  "0028_entry_verify_provider_binding.sql",
];

test("the migration directory is exactly the known chain", async () => {
  const names = (await readdir(migrationsDir)).filter((name) => name.endsWith(".sql")).sort();
  // The chain through 0028 is fixed history; later numbered migrations (0029 on, each pair's own
  // range) are added after it and must only be well-formed names.
  assert.deepEqual(names.slice(0, EXPECTED.length), EXPECTED);
  for (const later of names.slice(EXPECTED.length)) assert.match(later, /^00[2-9][0-9]_[a-z0-9_]+\.sql$/, later);
});

test("0021 still names the messaging tables and only 0019 creates them", async () => {
  const blocked = await readFile(path.join(migrationsDir, "0021_publication_producer_configuration.sql"), "utf8");
  assert.equal(blocked.includes("RAISE EXCEPTION"), true);
  assert.equal(blocked.includes("message_intent"), true);
  assert.equal(blocked.includes("delivery_attempt"), true);
  for (const name of EXPECTED) {
    const sql = await readFile(path.join(migrationsDir, name), "utf8");
    const createsIntent = sql.includes("CREATE TABLE public.message_intent");
    const createsAttempt = sql.includes("CREATE TABLE public.delivery_attempt");
    const creates = name === "0019_messaging_storage19.sql";
    assert.equal(createsIntent, creates, name);
    assert.equal(createsAttempt, creates, name);
  }
});
