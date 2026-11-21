// DB-free boundary checks with an EXPLICIT SYNTHETIC CanonicalSessionResolver seam.
// Real cookie/revocation/membership behavior requires separately bound Postgres proof; this suite supplies none.
import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "pg";
import type { Tx } from "@seats/db";
import { fixedClock } from "@seats/shared";
import { buildServer } from "../bootstrap/server.ts";
import type { SeatsAuth } from "../bootstrap/auth.ts";
import { createAuthContext } from "./session.ts";
import { SessionUnavailable, type CanonicalSessionResolver } from "./canonical-session.ts";

const ORIGIN = "http://127.0.0.1:3200";
const identity = { userId: "fake-user", sessionId: "fake-session" };
const WARD = "11111111-1111-4111-8111-111111111111";
const OTHER_WARD = "22222222-2222-4222-8222-222222222222";

async function boundary() {
  const observed: Headers[] = [];
  const currentCalls: { tx: Tx; identity: typeof identity }[] = [];
  const state = { unavailable: false, revoked: false };
  // No obsolete SDK.getSession fixture is used by this production helper.
  const auth = { options: { secret: "synthetic-session-csrf-boundary-secret" } } as unknown as SeatsAuth;
  const sessionResolver: CanonicalSessionResolver = {
    async resolve(headers) {
      observed.push(headers);
      if (state.unavailable) throw new SessionUnavailable();
      return headers.get("cookie") === "fake=session" ? identity : null;
    },
    async current(currentTx, captured) {
      currentCalls.push({ tx: currentTx, identity: captured });
      if (state.unavailable) throw new SessionUnavailable();
      return state.revoked ? null : captured;
    },
  };
  const app = await buildServer({ pool: {} as Pool, clock: fixedClock("2026-10-11T15:00:00Z"), auth, sessionResolver,
    publicOrigin: ORIGIN, requiredMigrations: [] });
  let effects = 0;
  // PLACEHOLDER: synthetic transaction rows, never a database connection. The real
  // authorizeActor SQL path records its arguments before returning these fixture rows.
  const sqlCalls: { sql: string; params: readonly unknown[] | undefined }[] = [];
  const tx: Tx = {
    async query<T extends Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]> {
      sqlCalls.push({ sql, params });
      return (params?.[1] === WARD
        ? [{ person_id: "synthetic-person", tenant_id: WARD, capabilities: ["member"] }]
        : []) as unknown as T[];
    },
  };
  app.post("/v1/fake-ward-boundary", async (request, reply) => {
    // Deliberately bypass an upstream envelope schema: this verifies the shared helper.
    const envelope = request.body as { tenant_context?: unknown };
    const result = await app.seatsAuth.ward(tx, request, envelope.tenant_context as string | undefined);
    return result.ok ? result.actor : app.seatsAuth.refuse(reply, result);
  });
  for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const) {
    // Deliberately lacks a plugin-local CSRF hook: the root must protect this mutation.
    app.route({ method, url: "/v1/fake-member-change", handler: async () => ({ effects: ++effects }) });
  }
  app.get("/v1/synthetic-current-session", async request => {
    const first = await app.seatsAuth.session(request);
    const second = await app.seatsAuth.session(request);
    await app.seatsAuth.currentSession(tx, request);
    await app.seatsAuth.currentSession(tx, request);
    return { samePreflight: first === second };
  });
  await app.ready();
  return { app, observed, sqlCalls, currentCalls, state, tx, effects: () => effects };
}

test("root rejects session mutations without a correct CSRF token before a plugin effect", async () => {
  // what_bug_this_catches: an integrated Origin-only placeholder bypassing session CSRF.
  const b = await boundary();
  try {
    const headers = { host: "127.0.0.1:3200", origin: ORIGIN, cookie: "fake=session" };
    const token = b.app.seatsAuth.csrfToken(identity);
    for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const) {
      for (const extra of [{}, { "x-seats-csrf": "wrong" }]) {
        const response = await b.app.inject({ method, url: "/v1/fake-member-change", headers: { ...headers, ...extra } });
        assert.equal(response.statusCode, 403);
        assert.equal(response.headers["cache-control"], "no-store");
      }
      assert.equal(b.effects(), ["POST", "PUT", "PATCH", "DELETE"].indexOf(method));
      const allowed = await b.app.inject({ method, url: "/v1/fake-member-change", headers: { ...headers, "x-seats-csrf": token } });
      assert.equal(allowed.statusCode, 200, allowed.body);
    }
    assert.equal(b.effects(), 4, "one effect per explicitly allowed mutation");
  } finally { await b.app.close(); }
});

test("ward boundary rejects malformed envelopes before SQL and keeps neutral refusals", async () => {
  // what_bug_this_catches: malformed envelope UUIDs reaching authorizeActor's UUID cast,
  // or non-string values throwing before a typed refusal at a provisional plugin seam.
  const b = await boundary();
  try {
    const headers = { host: "127.0.0.1:3200", origin: ORIGIN, cookie: "fake=session",
      "x-seats-csrf": b.app.seatsAuth.csrfToken(identity) };
    for (const tenant_context of ["", "not-a-uuid", null, 1, true, [], {}]) {
      const response = await b.app.inject({ method: "POST", url: "/v1/fake-ward-boundary",
        headers, payload: { tenant_context } });
      assert.equal(response.statusCode, 422, JSON.stringify(tenant_context));
      assert.deepEqual(response.json(), { error: "invalid_request" });
      assert.equal(response.headers["cache-control"], "no-store");
      assert.equal(b.sqlCalls.length, 0);
    }
    const mismatch = await b.app.inject({ method: "POST", url: "/v1/fake-ward-boundary",
      headers: { ...headers, "x-seats-ward": OTHER_WARD }, payload: { tenant_context: WARD } });
    assert.equal(mismatch.statusCode, 403);
    assert.deepEqual(mismatch.json(), { family: "forbidden" });
    assert.equal(mismatch.headers["cache-control"], "no-store");
    assert.equal(b.sqlCalls.length, 0);
    const refused = await b.app.inject({ method: "POST", url: "/v1/fake-ward-boundary",
      headers, payload: { tenant_context: OTHER_WARD } });
    assert.equal(refused.statusCode, 403);
    assert.deepEqual(refused.json(), mismatch.json());
    assert.equal(refused.headers["cache-control"], "no-store");
    assert.equal(b.sqlCalls.length, 1);
    const allowed = await b.app.inject({ method: "POST", url: "/v1/fake-ward-boundary",
      headers, payload: { tenant_context: WARD } });
    assert.equal(allowed.statusCode, 200);
    assert.deepEqual(allowed.json(), { actorId: "synthetic-person", tenantId: WARD, capabilities: ["member"] });
    assert.equal(allowed.headers["cache-control"], "no-store");
    assert.equal(b.sqlCalls.length, 2);
    assert.match(b.sqlCalls[1]!.sql, /seats_authorize\(\$1::uuid, \$2::uuid\)/);
    assert.deepEqual(b.sqlCalls[1]!.params, [identity.userId, WARD]);
    const signedOut = await b.app.inject({ method: "POST", url: "/v1/fake-ward-boundary",
      headers: { host: "127.0.0.1:3200", origin: ORIGIN }, payload: { tenant_context: "invalid" } });
    assert.equal(signedOut.statusCode, 401);
    assert.deepEqual(signedOut.json(), { family: "forbidden" });
    assert.equal(signedOut.headers["cache-control"], "no-store");
    assert.equal(b.sqlCalls.length, 2);
  } finally { await b.app.close(); }
});

test("CSRF checks actual Host and Origin even with a correct session token", async () => {
  // what_bug_this_catches: trusting only Origin, or trusting a forwarded host on an untrusted hop.
  const b = await boundary();
  try {
    const headers = { host: "127.0.0.1:3200", origin: ORIGIN, cookie: "fake=session", "x-seats-csrf": b.app.seatsAuth.csrfToken(identity) };
    for (const extra of [
      { origin: "https://foreign.invalid" },
      { host: "foreign.invalid" },
      { host: "foreign.invalid", "x-forwarded-host": "127.0.0.1:3200" },
    ]) {
      const response = await b.app.inject({ method: "POST", url: "/v1/fake-member-change", headers: { ...headers, ...extra } });
      assert.equal(response.statusCode, 403);
    }
    assert.equal(b.effects(), 0);
    assert.equal((await b.app.inject({ method: "POST", url: "/v1/fake-member-change", headers })).statusCode, 200);
  } finally { await b.app.close(); }
});

test("bearer credentials are stripped and unknown mutation paths stay neutral", async () => {
  // what_bug_this_catches: passing browser bearer tokens to auth or leaking a URL via 404.
  const b = await boundary();
  try {
    const response = await b.app.inject({ method: "GET", url: "/v1/auth/csrf", headers: { authorization: "Bearer fake-secret" } });
    assert.equal(response.statusCode, 401);
    assert.equal(b.observed.at(-1)?.has("authorization"), false);
    const missing = await b.app.inject({ method: "POST", url: "/v1/no-such/fake-secret", headers: { cookie: "fake=session" } });
    assert.equal(missing.statusCode, 404);
    assert.deepEqual(missing.json(), { error: "not_found" });
    assert.equal(missing.headers["cache-control"], "no-store");
  } finally { await b.app.close(); }
});

test("canonical resolver is mandatory, never a production anonymous default", () => {
  // what_bug_this_catches: silently optional resolver masking unadapted callers.
  assert.throws(() => createAuthContext({ auth: {} as SeatsAuth, publicOrigin: ORIGIN,
    secret: "synthetic-only", resolver: undefined! }), SessionUnavailable);
});
test("synthetic canonical outage is neutral503 with no cookie, cached grant or plugin effect", async () => {
  const b = await boundary(); b.state.unavailable = true;
  try {
    const r = await b.app.inject({ method: "POST", url: "/v1/fake-member-change",
      headers: { host: "127.0.0.1:3200", origin: ORIGIN, cookie: "fake=session" } });
    assert.equal(r.statusCode, 503); assert.deepEqual(r.json(), { error: "unavailable" });
    assert.equal(r.headers["cache-control"], "no-store"); assert.equal(r.headers["set-cookie"], undefined);
    assert.equal(b.effects(), 0); assert.equal(b.sqlCalls.length, 0);
  } finally { await b.app.close(); }
});
test("request preflight cache is not current-Tx authority and each current call is delegated", async () => {
  const b = await boundary();
  try {
    const r = await b.app.inject({ url: "/v1/synthetic-current-session", headers: { cookie: "fake=session" } });
    assert.deepEqual(r.json(), { samePreflight: true }); assert.equal(b.observed.length, 1);
    assert.equal(b.currentCalls.length, 2); assert.ok(b.currentCalls.every(call => call.tx === b.tx && call.identity === identity));
    assert.equal(b.sqlCalls.length, 0, "synthetic current seam is not real canonical SQL evidence");
  } finally { await b.app.close(); }
});
test("synthetic current-Tx revocation refuses ward before authorization SQL", async () => {
  const b = await boundary(); b.state.revoked = true;
  try {
    const r = await b.app.inject({ method: "POST", url: "/v1/fake-ward-boundary", headers: {
      host: "127.0.0.1:3200", origin: ORIGIN, cookie: "fake=session", "x-seats-csrf": b.app.seatsAuth.csrfToken(identity),
    }, payload: { tenant_context: WARD } });
    assert.equal(r.statusCode, 401); assert.deepEqual(r.json(), { family: "forbidden" });
    assert.equal(b.currentCalls.length, 1); assert.equal(b.currentCalls[0]!.tx, b.tx); assert.equal(b.sqlCalls.length, 0);
  } finally { await b.app.close(); }
});
