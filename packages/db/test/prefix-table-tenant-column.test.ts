// Static census of CREATE TABLE column lists in migrations 0001 through 0018.
// Opens no database connection and does not read 0021.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const migrationsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "migrations");

const PREFIX_FILES = [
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
];

const LOCKED_WITHOUT_TENANT = [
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

const NAMED = [
  "schema_migrations",
  "person",
  "identity_user",
  "identity_session",
  "identity_account",
  "identity_verification",
  "account_entry_challenge",
  "account_entry_rate_bucket",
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

test("prefix CREATE TABLE lists with no tenant_id column are locked", async () => {
  const without: string[] = [];
  for (const file of PREFIX_FILES) {
    const sql = await readFile(path.join(migrationsDir, file), "utf8");
    for (const table of createdTables(sql)) {
      if (!table.tenant) without.push(table.name);
    }
  }
  const actual = [...new Set(without)].sort();
  assert.deepEqual(actual, LOCKED_WITHOUT_TENANT);
  for (const name of NAMED) {
    assert.equal(actual.includes(name), true, name);
  }
});
