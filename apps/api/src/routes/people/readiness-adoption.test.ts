/** Actual Fastify inject + actual withTransaction/join domain over SCRIPTED
 * PoolClient responses. AuthContext/token decisions, entry and rate are synthetic.
 * No real DB, SDK/resolver, token storage or membership success is proved. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import Fastify, { type FastifyRequest } from "fastify";
import type { Pool } from "pg";
import type { Tx } from "@seats/db";
import { registerAccountReadinessRoutes, type ReadinessDeps } from "./readiness.ts";
import type { CurrentMemberAuth } from "./current-member-facts.ts";

type Assert<T extends true> = T;
type LegacyEntry = { enqueue(...args: unknown[]): Promise<void>; verify(...args: unknown[]): Promise<boolean> };
type RejectLegacyEntry = Assert<LegacyEntry extends ReadinessDeps["entry"] ? false : true>;
type RequireCurrent = Assert<"currentSession" extends keyof CurrentMemberAuth ? true : false>;
type RequireGate = Assert<{} extends Pick<ReadinessDeps, "rateGate"> ? false : true>;

const id = (end: string) => `10000000-0000-4000-8000-${end.padStart(12, "0")}`;
const cached = { userId: id("1"), sessionId: id("2") };
const statusToken = "synthetic-original-status-token";
const acceptedBody = { statusToken, roles: { rider: true, driver: false } };

function fixture() {
  const trace: string[] = [], queries: { sql: string; args: readonly unknown[] }[] = [];
  const registered: string[] = [];
  const state = { token: "original", admittedToken: "original", noSession: false, csrf: true,
    unavailable: false, currentUserId: cached.userId, transactionOpen: false,
    beginCalls: 0, verifyCalls: 0, gateCalls: 0, releaseCalls: 0,
    outcome: "uncertain" as "verified" | "uncertain" | "unavailable",
    onSession: undefined as ((r: FastifyRequest) => void) | undefined,
    onCurrent: undefined as ((r: FastifyRequest) => void) | undefined };
  const pool = { async connect() {
    trace.push("connect");
    return { async query(sql: string, args: readonly unknown[] = []) {
      queries.push({ sql, args }); trace.push(sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK" ? sql : "domain-query");
      if (sql === "BEGIN") { state.transactionOpen = true; return { rows: [] }; }
      if (sql === "COMMIT" || sql === "ROLLBACK") { state.transactionOpen = false; return { rows: [] }; }
      // Legacy cached-ID admission deliberately stays true even when the original
      // credential rotates. Only required currentSession can deny that token.
      if (sql.includes("seats_lock_current_authority")) return { rows: [{ locked: true }] };
      if (sql.includes("FROM identity_session")) return { rows: [{ id: cached.sessionId, user_id: cached.userId,
        expires_at: "2099-01-01T00:00:00Z" }] };
      if (sql.includes("seats_people_join_status")) return { rows: [{ tenant_id: id("3"), request_id: id("4"), state: "approved" }] };
      if (sql.includes("set_config")) return { rows: [] };
      if (sql.includes("FROM join_request")) return { rows: [{ given_name: "Synthetic", birth_date: "1990-01-01",
        phone: "+12025550123", person_id: id("5"), decided_by: id("6"), state: "approved" }] };
      // End this fixture at an honest missing verified-phone refusal. It observes
      // the real domain's supplied current user, never simulates successful join.
      if (sql.includes("SELECT phone_number FROM identity_user")) return { rows: [] };
      throw new Error("Unexpected scripted SQL shape");
    }, release() { state.releaseCalls++; trace.push("release"); } };
  } } as unknown as Pool;
  let auth: CurrentMemberAuth;
  auth = {
    async session(request) { assert.equal(this, auth); trace.push("session"); state.onSession?.(request); return state.noSession ? null : cached; },
    csrfAllows() { assert.equal(this, auth); trace.push("csrf"); return state.csrf; },
    async currentSession(_tx: Tx, request) {
      assert.equal(this, auth); assert.equal(state.transactionOpen, true);
      trace.push("currentSession"); state.onCurrent?.(request);
      if (state.unavailable) throw Object.assign(new Error("Session storage unavailable."), { statusCode: 503 });
      return state.token === state.admittedToken ? { userId: state.currentUserId, sessionId: cached.sessionId } : null;
    },
    async ward() { assert.equal(this, auth); trace.push("ward"); return { ok: false, status: 403, body: { family: "forbidden" } }; },
  };
  const deps: ReadinessDeps = { pool, clock: { now: () => new Date("2026-10-15T00:00:00Z") }, auth,
    entry: { async begin() { state.beginCalls++; return { status: "code-requested", challengeId: id("7") }; },
      async verify() { state.verifyCalls++; return { outcome: state.outcome, cookies: ["synthetic=token; HttpOnly; Secure"] }; } },
    rateGate: { async consume() { state.gateCalls++; return "allow"; } } };
  const app = Fastify({ logger: false });
  app.addHook("onRoute", route => { for (const method of [route.method].flat()) registered.push(`${method} ${route.url}`); });
  async function ready() { await registerAccountReadinessRoutes(app, deps); await app.ready(); }
  const join = () => app.inject({ method: "POST", url: "/v1/account-entry/accept-join", payload: acceptedBody });
  return { app, ready, state, trace, queries, registered, deps, join };
}

// what_bug_this_catches: cached live IDs do not prove the original cookie token
// is still current. No protected domain read may precede the caller-Tx fence.
for (const mode of ["rotated", "revoked", "unavailable", "missing-current"] as const) {
  test(`accept-join canonical ${mode} forbids domain effects despite live cached IDs`, async () => {
    const f = fixture();
    try {
      await f.ready();
      f.state.token = mode === "revoked" ? "revoked" : mode === "rotated" ? "rotated-under-same-IDs" : "original";
      f.state.unavailable = mode === "unavailable";
      if (mode === "missing-current") Reflect.deleteProperty(f.deps.auth, "currentSession");
      const r = await f.join();
      assert.ok(r.statusCode >= 400); assert.equal(r.headers["set-cookie"], undefined);
      assert.deepEqual(f.queries.map(q => q.sql), mode === "unavailable" || mode === "missing-current" ? ["BEGIN", "ROLLBACK"] : ["BEGIN", "COMMIT"]);
      assert.equal(f.state.releaseCalls, 1);
      assert.equal(f.queries.some(q => q.sql.includes("identity_session") || q.sql.includes("join_status")), false);
    } finally { await f.app.close(); }
  });
}

test("accept-join canonical currentSession is first and returned user is used", async () => {
  const f = fixture();
  try {
    await f.ready(); f.state.currentUserId = id("8");
    const r = await f.join(); assert.equal(r.statusCode, 422); // Real domain's missing verified phone.
    const begin = f.trace.indexOf("BEGIN"); assert.equal(f.trace[begin + 1], "currentSession");
    const lookup = f.queries.find(q => q.sql.includes("SELECT phone_number FROM identity_user"));
    assert.deepEqual(lookup?.args, [id("8")]);
    assert.equal(f.queries.some(q => q.sql.includes("identity_session")), false);
    assert.equal(f.state.releaseCalls, 1);
  } finally { await f.app.close(); }
});

for (const wait of ["preflight", "currentSession"] as const) {
  test(`accept-join canonical payload primitives captured before ${wait} await`, async () => {
    const f = fixture();
    try {
      const mutate = (request: FastifyRequest) => {
        const b = request.body as { statusToken: string; roles: { rider: boolean; driver: boolean } };
        b.statusToken = "mutated-token"; b.roles.rider = false; b.roles.driver = false;
      };
      if (wait === "preflight") f.state.onSession = mutate; else f.state.onCurrent = mutate;
      await f.ready(); const r = await f.join(); assert.equal(r.statusCode, 422);
      assert.deepEqual(f.queries.find(q => q.sql.includes("seats_people_join_status"))?.args,
        [createHash("sha256").update(statusToken).digest("hex")]);
      assert.ok(f.queries.some(q => q.sql.includes("SELECT phone_number FROM identity_user")), "authorized original role selection must survive mutation");
      assert.equal(f.trace[f.trace.indexOf("BEGIN") + 1], "currentSession");
    } finally { await f.app.close(); }
  });
}

test("readiness delegates exactly two facade endpoints once and preserves other routes", async () => {
  const f = fixture();
  try {
    await f.ready();
    for (const path of ["POST /v1/account-entry/start", "POST /v1/account-entry/verify", "POST /v1/account-entry/accept-join",
      "GET /v1/account-entry/driver-facts", "PATCH /v1/account-entry/driver-facts", "GET /v1/account-entry/join-requests",
      "POST /v1/account-entry/join-requests/:requestId/decision", "GET /v1/people/:personId/facts"]) {
      assert.equal(f.registered.filter(v => v === path).length, 1, path);
    }
    const start = await f.app.inject({ method: "POST", url: "/v1/account-entry/start", payload: { flow: "signin", phone: "+12025550123" } });
    assert.equal(start.statusCode, 200); assert.deepEqual(start.json(), { status: "code-requested", challengeId: id("7") });
    assert.equal(start.headers["cache-control"], "no-store, private");
    const verify = await f.app.inject({ method: "POST", url: "/v1/account-entry/verify", payload: { challengeId: id("7"), code: "123456" } });
    assert.equal(verify.statusCode, 400); assert.deepEqual(verify.json(), { error: "entry_unavailable" });
    assert.equal(verify.headers["set-cookie"], undefined);
    assert.equal(f.state.gateCalls, 2); assert.equal(f.state.beginCalls, 1); assert.equal(f.state.verifyCalls, 1);
    assert.deepEqual(f.queries, [], "facade delegates service instead of legacy identity queries");
  } finally { await f.app.close(); }
});

test("readiness missing required gate cannot fall back to legacy entry implementation", async () => {
  const f = fixture();
  try {
    Reflect.deleteProperty(f.deps, "rateGate"); await f.ready();
    const start = await f.app.inject({ method: "POST", url: "/v1/account-entry/start", payload: { flow: "signup", phone: "+12025550123" } });
    const verify = await f.app.inject({ method: "POST", url: "/v1/account-entry/verify", payload: { challengeId: id("7"), code: "123456" } });
    assert.equal(start.statusCode, 200); assert.equal(verify.statusCode, 400);
    assert.equal(f.state.beginCalls, 0); assert.equal(f.state.verifyCalls, 0); assert.deepEqual(f.queries, []);
  } finally { await f.app.close(); }
});

for (const problem of ["anonymous", "csrf", "empty-token", "long-token", "malformed-roles"] as const) {
  test(`accept-join existing validation ${problem} stays effect-free`, async () => {
    const f = fixture();
    try {
      await f.ready(); f.state.noSession = problem === "anonymous"; f.state.csrf = problem !== "csrf";
      const payload = problem === "empty-token" ? { ...acceptedBody, statusToken: "" }
        : problem === "long-token" ? { ...acceptedBody, statusToken: "x".repeat(257) }
        : problem === "malformed-roles" ? { ...acceptedBody, roles: { rider: true, driver: "yes" } } : acceptedBody;
      const r = await f.app.inject({ method: "POST", url: "/v1/account-entry/accept-join", payload });
      assert.equal(r.statusCode, problem === "anonymous" || problem === "csrf" ? 403 : 422);
      assert.deepEqual(f.queries, []); assert.equal(f.state.releaseCalls, 0);
    } finally { await f.app.close(); }
  });
}
