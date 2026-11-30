// The structural "keyed" test behind the shared RLS catalog check (review N5), on the expressions
// pg_get_expr renders. No database.
import assert from "node:assert/strict";
import test from "node:test";
import pg from "pg";
import { auditWritableTablesRls, restrictsToWard } from "./rls-audit.ts";

const EQUALITY = "(tenant_id = (NULLIF(current_setting('seats.tenant_id'::text, true), ''::text))::uuid)";

test("global allowlist exempts only tenant keys, never enabled and forced RLS", async (t) => {
  // what_bug_this_catches: ruling008 item10, the global allowlist continuing before all RLS checks.
  // Labelled catalog-response double: proves audit classification, not live Postgres enforcement.
  const rows = [
    { name: "identity_user", rls: false, forced: false, writable: true },
    { name: "identity_session", rls: true, forced: false, writable: true },
    { name: "identity_account", rls: true, forced: true, writable: true },
    { name: "constructor", rls: true, forced: true, writable: true },
    { name: "custom_global", rls: false, forced: false, writable: true },
  ];
  const fakeClient = function () {
    return {
      connect: async () => {},
      end: async () => {},
      query: async (sql: string) => ({ rows: sql.includes("has_table_privilege") ? rows : [] }),
    };
  } as unknown as typeof pg.Client;
  t.mock.method(pg, "Client", fakeClient);
  const result = await auditWritableTablesRls("postgres://synthetic.invalid/unused", { allowGlobal: { custom_global: "synthetic global catalog fixture" } });
  assert.deepEqual(result.findings, [
    { table: "identity_user", problem: "rls_disabled" },
    { table: "identity_session", problem: "rls_not_forced" },
    { table: "constructor", problem: "no_tenant_policy_for_role" },
    { table: "custom_global", problem: "rls_disabled" },
  ]);
  assert.deepEqual(result.allowedGlobal, ["identity_user", "identity_session", "identity_account", "custom_global"]);
  assert.equal(result.audited.length, 5, "positive fully forced global row remains audited without a tenant policy");
});

test("the foundation's tenant equality restricts rows to the ward", () => {
  // what_bug_this_catches: a structural check so strict that the real policies fail it.
  assert.equal(restrictsToWard(EQUALITY), true);
  assert.equal(restrictsToWard("(tenant_marker.tenant_id = (NULLIF(current_setting('seats.tenant_id'::text, true), ''::text))::uuid)", "tenant_marker"), true);
  assert.equal(restrictsToWard(`(${EQUALITY} AND (label <> ''::text))`), true);
  assert.equal(restrictsToWard(`((created_at IS NOT NULL) AND ${EQUALITY})`), true);
});

test("an expression that only mentions the ward setting, or ORs the equality, does not", () => {
  // what_bug_this_catches: review N5, a substring match that passes `true OR current_setting(...)`.
  for (const expression of [
    "true",
    "(true OR (current_setting('seats.tenant_id'::text, true) IS NULL))",
    `(${EQUALITY} OR true)`,
    `(true OR ${EQUALITY})`,
    // AND binds tighter than OR: this is (equality AND true) OR true, so it admits every row.
    "tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid AND true OR true",
    "(current_setting('seats.tenant_id'::text, true) IS NOT NULL)",
    "(tenant_id IS NOT NULL)",
    "(tenant_id = (NULLIF(current_setting('seats.other_id'::text, true), ''::text))::uuid)",
    "(other_id = (NULLIF(current_setting('seats.tenant_id'::text, true), ''::text))::uuid)",
    "(m.tenant_id = (NULLIF(current_setting('seats.tenant_id'::text, true), ''::text))::uuid)",
    "('tenant_id = x AND y' = 'z')",
    `${EQUALITY}\nOR true`,
    `NOT (${EQUALITY})`,
    "",
  ]) {
    assert.equal(restrictsToWard(expression), false, expression);
  }
});
