// Filename, hash, and prefix-table census. Opens no database connection.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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

const HASHES: Record<string, string> = {
  "0019_messaging_storage19.sql": "fe3635da3a4e14700d4506feb4bbe7fa489165237fd5cfdfdaa125881739d157",
  "0021_publication_producer_configuration.sql": "7f061cf6dfb29beb6742d95aded2fc0c0af341be579efdbede314882d48fe903",
  "0023_matching_source_facts.sql": "3b020e13bd89edfd32ecdad82707b7b598c383bab399d66c500f2fd1ca6196ad",
  "0027_driver_address_read_audit.sql": "f40f1a4b89b2438398245efcfd725778b0b8e8b3c40b1a6a6e222779db54e8e7",
  "0028_entry_verify_provider_binding.sql": "f4a17de946e55c0458b096b08243434cc27e03bf0985b08816270efacd32dedb",
};

const PREFIX_FILES = EXPECTED.filter((name) => name < "0019_");

const WITHOUT_TENANT = [
  "account_entry_challenge",
  "account_entry_rate_bucket",
  "identity_account",
  "identity_session",
  "identity_user",
  "identity_verification",
  "join_attempt",
  "person",
  "person_auth_link",
  "schema_migrations",
  "supply_physical_vehicle",
];

function createdTables(sql: string): { name: string; tenant: boolean }[] {
  const found: { name: string; tenant: boolean }[] = [];
  const re = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(sql))) {
    let i = match.index + match[0].length;
    while (/\s/.test(sql[i] ?? "")) i += 1;
    let name = "";
    if (sql[i] === '"') {
      i += 1;
      while (sql[i] && sql[i] !== '"') {
        name += sql[i];
        i += 1;
      }
      i += 1;
    } else {
      while (/[A-Za-z0-9_.]/.test(sql[i] ?? "")) {
        name += sql[i];
        i += 1;
      }
    }
    while (/\s/.test(sql[i] ?? "")) i += 1;
    if (sql[i] !== "(") continue;
    let depth = 0;
    let body = "";
    for (; i < sql.length; i += 1) {
      const c = sql[i];
      if (c === "'") {
        body += c;
        i += 1;
        while (i < sql.length) {
          body += sql[i];
          if (sql[i] === "'" && sql[i + 1] === "'") {
            body += sql[i + 1];
            i += 2;
            continue;
          }
          if (sql[i] === "'") break;
          i += 1;
        }
        continue;
      }
      if (c === "(") depth += 1;
      if (c === ")") {
        depth -= 1;
        if (depth === 0) break;
      }
      body += c;
    }
    const unqualified = name.split(".").pop() ?? name;
    found.push({ name: unqualified, tenant: /\btenant_id\b/i.test(body) });
  }
  return found;
}

test("sorted migration basenames are the known chain and five numbers are absent", async () => {
  const names = (await readdir(migrationsDir)).filter((name) => name.endsWith(".sql")).sort();
  // The chain through 0028 is fixed history; later numbered migrations (0029 on, each pair's own
  // range) are added after it and must only be well-formed names.
  assert.deepEqual(names.slice(0, EXPECTED.length), EXPECTED);
  for (const later of names.slice(EXPECTED.length)) assert.match(later, /^00[2-9][0-9]_[a-z0-9_]+\.sql$/, later);
  for (const missing of ["0020_", "0022_", "0024_", "0025_", "0026_"]) {
    assert.equal(names.some((name) => name.startsWith(missing)), false, missing);
  }
});

test("five migration files keep their sha256 locks", async () => {
  for (const [name, expected] of Object.entries(HASHES)) {
    const bytes = await readFile(path.join(migrationsDir, name));
    const actual = createHash("sha256").update(bytes).digest("hex");
    assert.equal(actual, expected, name);
  }
});

test("0019 has no CREATE POLICY and 0021 still contains RAISE EXCEPTION", async () => {
  const storage = await readFile(path.join(migrationsDir, "0019_messaging_storage19.sql"), "utf8");
  const producer = await readFile(path.join(migrationsDir, "0021_publication_producer_configuration.sql"), "utf8");
  assert.equal(storage.includes("CREATE POLICY"), false);
  assert.equal(producer.includes("RAISE EXCEPTION"), true);
});

test("prefix CREATE TABLE lists with no tenant_id stay the locked eleven", async () => {
  const without: string[] = [];
  for (const file of PREFIX_FILES) {
    const sql = await readFile(path.join(migrationsDir, file), "utf8");
    for (const table of createdTables(sql)) {
      if (!table.tenant) without.push(table.name);
    }
  }
  assert.deepEqual([...new Set(without)].sort(), WITHOUT_TENANT);
});
