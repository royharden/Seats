// Static census of packages/db/migrations. Reads files only. Opens no database.
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";

const MIGRATIONS = new URL("../migrations/", import.meta.url);
const TABLES = ["message_intent", "delivery_attempt"] as const;

function statements(sql: string): string[] {
  const out: string[] = [];
  let current = "";
  let i = 0;
  while (i < sql.length) {
    if (sql.startsWith("--", i)) {
      const end = sql.indexOf("\n", i);
      i = end === -1 ? sql.length : end + 1;
      continue;
    }
    if (sql.startsWith("/*", i)) {
      const end = sql.indexOf("*/", i + 2);
      i = end === -1 ? sql.length : end + 2;
      continue;
    }
    const ch = sql[i];
    if (ch === "'") {
      current += ch;
      i += 1;
      while (i < sql.length) {
        current += sql[i];
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            current += sql[i + 1];
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "$") {
      const tag = /^\$[A-Za-z0-9_]*\$/.exec(sql.slice(i));
      if (tag) {
        const end = sql.indexOf(tag[0], i + tag[0].length);
        const stop = end === -1 ? sql.length : end + tag[0].length;
        current += sql.slice(i, stop);
        i = stop;
        continue;
      }
    }
    if (ch === ";") {
      if (current.trim()) out.push(current.trim());
      current = "";
      i += 1;
      continue;
    }
    current += ch;
    i += 1;
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

function createsTable(statement: string, table: string): boolean {
  return new RegExp(
    `^CREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(?:ONLY\\s+)?(?:public\\s*\\.\\s*)?(?:"${table}"|${table})\\b`,
    "i",
  ).test(statement);
}

function grantsOrPolicies(statement: string, table: string): boolean {
  if (!/^(?:GRANT|CREATE\s+POLICY)\b/i.test(statement)) return false;
  const on = statement.match(/\bON\b([\s\S]*)/i);
  if (!on) return false;
  return new RegExp(`(?:public\\s*\\.\\s*)?(?:"${table}"|${table})\\b`, "i").test(on[1]!);
}

async function census(): Promise<readonly string[]> {
  const names = (await readdir(MIGRATIONS)).filter((name) => name.endsWith(".sql")).sort();
  const parsed = await Promise.all(names.map(async (name) => ({
    name,
    statements: statements(await readFile(new URL(name, MIGRATIONS), "utf8")),
  })));
  const created = new Set(TABLES.filter((table) => parsed.some((file) => file.statements.some((statement) => createsTable(statement, table)))));
  return parsed
    .filter((file) => TABLES.some((table) => !created.has(table) && file.statements.some((statement) => grantsOrPolicies(statement, table))))
    .map((file) => file.name);
}

test("a grant or policy on message_intent or delivery_attempt is not reported once a migration creates that table", async () => {
  // what_bug_this_catches: 0021 still looks like a missing-table grant after 0019 creates both tables, or 0001 is treated as that gap.
  const names = (await readdir(MIGRATIONS)).filter((name) => name.endsWith(".sql"));
  assert.ok(names.includes("0001_foundation.sql"));
  assert.ok(names.includes("0019_messaging_storage19.sql"));
  assert.ok(names.includes("0021_publication_producer_configuration.sql"));
  const report = await census();
  assert.equal(report.includes("0021_publication_producer_configuration.sql"), false);
  assert.equal(report.includes("0001_foundation.sql"), false);
  assert.deepEqual(report, []);
});
