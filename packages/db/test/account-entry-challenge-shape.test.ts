// Static shape of account_entry_challenge in 0009. Opens no database connection.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const migrationPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "migrations",
  "0009_auth_readiness_core.sql",
);

test("account_entry_challenge has no tenant column and an app session policy", async () => {
  const sql = await readFile(migrationPath, "utf8");
  const table = sql.match(/CREATE TABLE public\.account_entry_challenge \(([\s\S]*?)\n\);/);
  assert.ok(table, "CREATE TABLE public.account_entry_challenge is present");
  assert.equal(/\btenant_id\b/.test(table[1] ?? ""), false);

  assert.equal(sql.includes("ALTER TABLE public.account_entry_challenge ENABLE ROW LEVEL SECURITY;"), true);
  assert.equal(sql.includes("ALTER TABLE public.account_entry_challenge FORCE ROW LEVEL SECURITY;"), true);

  const policy = sql.match(/CREATE POLICY entry_challenge_app ON public\.account_entry_challenge TO seats_app\s+USING \(session_user='seats_app'\) WITH CHECK \(session_user='seats_app'\);/);
  assert.ok(policy);

  assert.equal(sql.includes("CREATE TABLE message_intent"), false);
  assert.equal(sql.includes("CREATE TABLE delivery_attempt"), false);
  assert.equal(sql.includes("message_intent"), false);
  assert.equal(sql.includes("delivery_attempt"), false);
});
