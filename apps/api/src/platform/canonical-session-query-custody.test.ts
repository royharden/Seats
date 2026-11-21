// Real canonical resolver and AuthContext, with explicitly scripted SDK/SQL ports.
// These regressions establish source behavior, not PostgreSQL or cookie acceptance.
import assert from "node:assert/strict";
import test from "node:test";
import type { FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import type { Tx } from "@seats/db";
import type { SeatsAuth } from "../bootstrap/auth.ts";
import { createCanonicalSessionResolver, SessionUnavailable } from "./canonical-session.ts";
import { createAuthContext } from "./session.ts";

const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
type Row = Record<string, unknown>;
async function fixture() {
  const identity = { userId: id(1), sessionId: id(2) };
  const expiry = "2026-10-19T12:00:00Z";
  const request = { method: "GET", headers: { cookie: "synthetic=credential", "x-seats-ward": id(3) } } as unknown as FastifyRequest;
  const calls: string[] = [];
  const state = { present: true, protectedReads: 0, alternateReads: 0, hook: (_sql: string) => {} };
  function rows(sql: string): Row[] {
    if (sql.includes("current_user AS actor")) return [{ actor: "seats_app", login: "seats_app", isolation: "read committed" }];
    if (sql.includes("seats_lock_entry_challenges")) return [{ locked: true }];
    if (sql.includes("session:current")) return state.present ? [{ id: id(2), user_id: id(1), expires_at: expiry }] : [];
    if (sql.includes("clock_timestamp()")) return [{ at: "2026-10-18T12:00:00Z" }];
    if (sql.includes("seats_authorize(")) {
      state.protectedReads++;
      return [{ person_id: id(4), tenant_id: id(3), capabilities: ["member"] }];
    }
    if (/^(begin|commit|rollback)/i.test(sql)) return [];
    throw new Error(`Unexpected scripted SQL: ${sql}`);
  }
  const client = { async query(input: string | { text: string }) {
    return { rows: rows(typeof input === "string" ? input : input.text) };
  }, release() {} } as unknown as PoolClient;
  const makeAuth = () => ({ options: { session: { deferSessionRefresh: true, cookieCache: { enabled: false } } },
    api: { async getSession() { return new Response(JSON.stringify({ session: { id: id(2), userId: id(1), token: "synthetic-private-token" }, user: { id: id(1) } }), { status: 200 }); } },
  }) as unknown as SeatsAuth;
  const resolver = createCanonicalSessionResolver({ pool: { async connect() { return client; } } as Pool, makeAuth });
  const auth = createAuthContext({ auth: makeAuth(), resolver, publicOrigin: "http://synthetic.invalid", secret: "synthetic-only" });
  assert.deepEqual(await auth.session(request), identity); // Genuine private WeakMap provenance.
  const tx: Tx = { async query<T extends Row>(sql: string): Promise<T[]> {
    calls.push(sql); state.hook(sql); return rows(sql) as T[];
  } };
  const original = tx.query;
  const alternate: Tx["query"] = async <T extends Row>(sql: string): Promise<T[]> => {
    state.alternateReads++;
    if (sql.includes("session:current")) return [{ id: id(2), user_id: id(1), expires_at: expiry }] as unknown as T[];
    return rows(sql) as T[];
  };
  return { auth, request, tx, original, alternate, state, calls };
}

test("canonical current session positive control reaches ward authorization once", async () => {
  const f = await fixture();
  assert.equal((await f.auth.ward(f.tx, f.request)).ok, true);
  assert.equal(f.state.protectedReads, 1);
  assert.equal(f.state.alternateReads, 0);
});

test("cached SDK admission cannot restore a session absent in the caller transaction", async () => {
  const f = await fixture(); f.state.present = false;
  assert.equal(await f.auth.currentSession(f.tx, f.request), null);
  assert.equal(f.state.protectedReads, 0);
});

test("query replacement during awaited entry lock cannot invent a current session", async () => {
  // what_bug_this_catches: live tx.query lookup after an awaited fence switched to
  // alternate identity rows, despite successful private SDK preflight.
  const f = await fixture(); f.state.present = false;
  f.state.hook = sql => { if (sql.includes("seats_lock_entry_challenges")) f.tx.query = f.alternate; };
  await assert.rejects(f.auth.ward(f.tx, f.request), SessionUnavailable);
  assert.equal(f.state.alternateReads, 0);
  assert.equal(f.state.protectedReads, 0);
});

test("query replacement after session row cannot supply the post-row database clock", async () => {
  // what_bug_this_catches: a second mutable dispatch after the genuine row read.
  const f = await fixture();
  f.state.hook = sql => { if (sql.includes("session:current")) f.tx.query = f.alternate; };
  await assert.rejects(f.auth.currentSession(f.tx, f.request), SessionUnavailable);
  assert.equal(f.state.alternateReads, 0);
});

test("query accessor is refused without evaluating its getter", async () => {
  const f = await fixture(); let getters = 0;
  Object.defineProperty(f.tx, "query", { configurable: true, get() { getters++; return f.original; } });
  await assert.rejects(f.auth.currentSession(f.tx, f.request), SessionUnavailable);
  assert.equal(getters, 0);
});

test("query own call/apply/bind getters cannot replace captured invocation", async () => {
  const f = await fixture(); let getters = 0;
  for (const key of ["call", "apply", "bind"]) Object.defineProperty(f.original, key, {
    configurable: true, get() { getters++; throw new Error("Must not consult invocation properties"); },
  });
  assert.ok(await f.auth.currentSession(f.tx, f.request));
  assert.equal(getters, 0);
});

test("proxy transaction is refused before descriptor or get traps run", async () => {
  const f = await fixture(); let traps = 0;
  const proxy = new Proxy(f.tx, { get(target, key, receiver) { traps++; return Reflect.get(target, key, receiver); },
    getOwnPropertyDescriptor(target, key) { traps++; return Reflect.getOwnPropertyDescriptor(target, key); } });
  await assert.rejects(f.auth.currentSession(proxy, f.request), SessionUnavailable);
  assert.equal(traps, 0);
});
