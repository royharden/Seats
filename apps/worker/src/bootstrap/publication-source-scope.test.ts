/** Scripted pool/transaction protocol tests. These do not execute PostgreSQL,
 * role/RLS/ACL policy, source qualification or a mounted publication runtime. */
import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "pg";
import { TransactionUncertainError } from "../../../../packages/db/src/tx.ts";
import { createPublicationSourceScopeResolver, PublicationSourceScopeUnavailable } from "./publication-source-scope.ts";

const source = "a0000000-0000-4000-8000-000000000001";
const tenant = "20000000-0000-4000-8000-000000000002";
const person = "30000000-0000-4000-8000-000000000003";
const row = () => ({ tenant_id: tenant, source_outbox_id: source, recipient_person_id: person });
function fixture(rows: Record<string, unknown>[] = [row()], fail?: "read" | "commit" | "rollback") {
  const events: string[] = [];
  const error = new Error("scripted SQL unavailable");
  const calls: { sql: string; args: unknown[] | undefined }[] = [];
  const client = {
    async query(sql: string, args?: unknown[]) {
      events.push(sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK" ? sql : sql.startsWith("SET ") ? "ISOLATION" : "RPC");
      calls.push({ sql, args });
      if (sql.includes("seats_resolve_publication_worker_source")) {
        if (fail === "read" || fail === "rollback") throw error;
        return { rows };
      }
      if (sql === "COMMIT" && fail === "commit" || sql === "ROLLBACK" && fail === "rollback") throw error;
      return { rows: [] };
    },
    release(destroy = false) { events.push(destroy ? "DISCARD" : "RELEASE"); },
  };
  const pool = { async connect() { events.push("CONNECT"); return client; } } as unknown as Pool;
  return { resolve: createPublicationSourceScopeResolver(pool), events, calls, error };
}

test("actual transaction protocol resolves only fixed source metadata and commits before return", async () => {
  const f = fixture();
  const scope = await f.resolve(source.toUpperCase());
  assert.deepEqual(scope, { tenantId: tenant, sourceOutboxId: source, recipientPersonId: person });
  assert.equal(Object.isFrozen(scope), true);
  assert.deepEqual(f.events, ["CONNECT", "BEGIN", "ISOLATION", "RPC", "COMMIT", "RELEASE"]);
  assert.deepEqual(f.calls.find(c => c.sql.includes("seats_resolve_publication_worker_source"))?.args, [source]);
});

test("what_bug_this_catches: queue objects, tenant selectors and invalid UUIDs never reach a connection", async () => {
  for (const input of [null, {}, { sourceOutboxId: source, tenantId: tenant }, "", "not-a-uuid", source + "';SELECT 1"] as unknown[]) {
    const f = fixture();
    assert.equal(await f.resolve(input as string), null);
    assert.deepEqual(f.events, []);
  }
});

test("missing or busy canonical source is a null result, not a fabricated scope", async () => {
  const f = fixture([]);
  assert.equal(await f.resolve(source), null);
  assert.deepEqual(f.events, ["CONNECT", "BEGIN", "ISOLATION", "RPC", "COMMIT", "RELEASE"]);
});

test("what_bug_this_catches: ambiguous/cross-source/directory-shaped RPC output rolls back", async () => {
  for (const rows of [[row(), row()], [{ ...row(), source_outbox_id: person }],
    [{ ...row(), tenant_id: null }], [{ ...row(), recipient_person_id: "invalid" }],
    [{ ...row(), phone: "+15555550123" }], [{ source_outbox_id: source }]]) {
    const f = fixture(rows);
    await assert.rejects(f.resolve(source), PublicationSourceScopeUnavailable);
    assert.deepEqual(f.events, ["CONNECT", "BEGIN", "ISOLATION", "RPC", "ROLLBACK", "RELEASE"]);
  }
});

test("SQL failure escapes once without retry or an unavailable-as-delivered result", async () => {
  const f = fixture([row()], "read");
  await assert.rejects(f.resolve(source), error => error === f.error);
  assert.deepEqual(f.events, ["CONNECT", "BEGIN", "ISOLATION", "RPC", "ROLLBACK", "RELEASE"]);
});

test("what_bug_this_catches: uncertain COMMIT discards connection and exposes no source scope", async () => {
  const f = fixture([row()], "commit");
  await assert.rejects(f.resolve(source), error => error instanceof TransactionUncertainError && error.phase === "commit");
  assert.deepEqual(f.events, ["CONNECT", "BEGIN", "ISOLATION", "RPC", "COMMIT", "ROLLBACK", "DISCARD"]);
});

test("failed rollback discards the connection and retains transaction uncertainty", async () => {
  const f = fixture([row()], "rollback");
  await assert.rejects(f.resolve(source), error => error instanceof TransactionUncertainError && error.phase === "rollback");
  assert.deepEqual(f.events, ["CONNECT", "BEGIN", "ISOLATION", "RPC", "ROLLBACK", "DISCARD"]);
});
