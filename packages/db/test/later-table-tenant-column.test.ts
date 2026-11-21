// Static census of CREATE TABLE in migrations 0023, 0027, and 0028.
// Opens no database connection and does not read 0021.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const migrationsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "migrations");

const FILES = [
  "0023_matching_source_facts.sql",
  "0027_driver_address_read_audit.sql",
  "0028_entry_verify_provider_binding.sql",
];

const LOCKED = [
  { name: "public.matching_source_revision", tenant: true },
  { name: "public.matching_request_operation_fact", tenant: true },
  { name: "public.matching_pickup_place_fact", tenant: true },
  { name: "driver_card_address_access", tenant: true },
  { name: "public.entry_verify_provider_binding", tenant: false },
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
    found.push({ name, tenant: /\btenant_id\b/i.test(body) });
  }
  return found;
}

test("later CREATE TABLE names and tenant_id columns are locked", async () => {
  const actual: { name: string; tenant: boolean }[] = [];
  for (const file of FILES) {
    const sql = await readFile(path.join(migrationsDir, file), "utf8");
    actual.push(...createdTables(sql));
  }
  assert.deepEqual(actual, LOCKED);
  assert.equal(actual[3]?.name.includes("."), false);
  assert.equal(actual.slice(0, 4).every((table) => table.tenant), true);
  assert.equal(actual[4]?.tenant, false);
});
