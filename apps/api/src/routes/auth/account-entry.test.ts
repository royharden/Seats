/** Fastify inject only, no listener. Actual shared session/CSRF helper with a
 * EXPLICIT SYNTHETIC CanonicalSessionResolver boundary; entry service and rate gate are STUBBED.
 * These tests do not establish PG sessions, real DB rate limits or ACK/COMMIT.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify, { type FastifyRequest } from "fastify";
import { createAuthContext, type AuthContextOptions, type SessionIdentity } from "../../platform/session.ts";
import type { CanonicalSessionResolver } from "../../platform/canonical-session.ts";
import { registerAccountEntryRoutes, type AccountEntryRouteDependencies, type EntryRateInput } from "./account-entry.ts";

const challengeId = "10000000-0000-4000-8000-000000000001";
const userId = "10000000-0000-4000-8000-000000000002";
const sessionId = "10000000-0000-4000-8000-000000000003";
const phone = "+12025550123";
const privateValue = "PRIVATE-SDK-USER-TOKEN-PROVIDER-DETAIL";
const startBody = { flow: "signin", phone };
const verifyBody = { challengeId, code: "123456" };
const cookies = ["better-auth.session_token=synthetic-token; Path=/; HttpOnly; Secure; SameSite=Lax",
  "better-auth.session_data=synthetic-data; Path=/; HttpOnly; Secure; SameSite=Lax"];
const unavailable = { error: "entry_unavailable" };

function fixture() {
  const calls: string[] = [];
  const begun: unknown[] = [], verified: unknown[] = [], limited: EntryRateInput[] = [];
  const state = { session: null as SessionIdentity | null,
    rate: "allow" as "allow" | "deny", rateThrows: false,
    beginThrows: false, beginNull: false, verifyThrows: false,
    outcome: "verified" as "verified" | "unavailable" | "uncertain", cookies: [...cookies],
    onSession: undefined as ((request: FastifyRequest) => void | Promise<void>) | undefined,
    onRate: undefined as ((input: EntryRateInput) => void | Promise<void>) | undefined,
    onVerify: undefined as (() => Promise<void>) | undefined,
    resolverHeaders: null as Headers | null };
  // Test seam only: no SDK session route, canonical SQL, mutex or cookie proof.
  const resolver: CanonicalSessionResolver = {
    async resolve(headers) {
      state.resolverHeaders = headers;
      return state.session;
    },
    async current() { throw new Error("Facade fixture does not perform canonical current-Tx work"); },
  };
  const shared = createAuthContext({ auth: {} as AuthContextOptions["auth"], resolver,
    publicOrigin: "https://seats.invalid", secret: "synthetic-CSRF-test-secret-only" });
  const deps: AccountEntryRouteDependencies = {
    auth: { async session(request) { calls.push("session"); await state.onSession?.(request); return shared.session(request); },
      csrfAllows(request, session) { calls.push("csrf"); return shared.csrfAllows(request, session); } },
    rateGate: { async consume(input) {
      calls.push("rate"); limited.push(input); await state.onRate?.(input);
      if (state.rateThrows) throw new Error(privateValue);
      return state.rate;
    } },
    entry: { async begin(input) {
      calls.push("begin"); begun.push(input);
      if (state.beginThrows) throw new Error(privateValue);
      return state.beginNull ? null : { status: "code-requested", challengeId,
        user: privateValue, token: privateValue, delivery: privateValue, cookies: [...cookies] };
    }, async verify(input) {
      calls.push("verify"); verified.push(input); await state.onVerify?.();
      if (state.verifyThrows) throw new Error(privateValue);
      return { outcome: state.outcome, cookies: state.cookies, user: privateValue, body: privateValue, token: privateValue };
    } },
  };
  const app = Fastify({ logger: false });
  registerAccountEntryRoutes(app, deps);
  const headers = (extras: Record<string, string> = {}) => ({ host: "seats.invalid", origin: "https://seats.invalid",
    ...(state.session ? { "x-seats-csrf": shared.csrfToken(state.session) } : {}), ...extras });
  return { app, deps, calls, state, begun, verified, limited, headers };
}

function protectedResponse(response: { headers: Record<string, unknown>; body: string }, hasCookies = false) {
  assert.equal(response.headers["cache-control"], "no-store, private");
  assert.equal(response.headers.pragma, "no-cache");
  assert.equal(response.headers.expires, "0");
  assert.equal(response.headers["referrer-policy"], "no-referrer");
  if (!hasCookies) assert.equal(response.headers["set-cookie"], undefined);
  assert.equal(response.body.includes(privateValue), false);
  assert.equal(response.body.includes(phone), false);
  assert.equal(response.body.includes("synthetic-token"), false);
}

// what_bug_this_catches: neutral response branches must not expose whether an
// account/provider/storage/rate path exists, or serialize any SDK/private data.
for (const branch of ["known", "unknown", "storage-error", "rate-denied", "rate-error", "missing-rate", "missing-service"] as const) {
  test(`entry start neutral branch ${branch} has only status and opaque challenge`, async () => {
    const f = fixture();
    try {
      f.state.beginNull = branch === "unknown"; f.state.beginThrows = branch === "storage-error";
      f.state.rate = branch === "rate-denied" ? "deny" : "allow"; f.state.rateThrows = branch === "rate-error";
      if (branch === "missing-rate") Reflect.deleteProperty(f.deps, "rateGate");
      if (branch === "missing-service") Reflect.deleteProperty(f.deps, "entry");
      const r = await f.app.inject({ method: "POST", url: "/v1/account-entry/start", headers: f.headers(), payload: startBody });
      assert.equal(r.statusCode, 200); protectedResponse(r);
      const body = r.json(); assert.deepEqual(Object.keys(body).sort(), ["challengeId", "status"]);
      assert.equal(body.status, "code-requested"); assert.match(body.challengeId, /^[0-9a-f-]{36}$/);
      assert.equal(f.begun.length, ["known", "unknown", "storage-error"].includes(branch) ? 1 : 0);
    } finally { await f.app.close(); }
  });
}

for (const route of ["start", "verify"] as const) {
  for (const problem of ["wrong-origin", "wrong-host", "missing-session-token", "wrong-session-token"] as const) {
    test(`entry shared CSRF ${route} ${problem} refuses before limiter/service`, async () => {
      const f = fixture();
      try {
        if (problem.includes("session-token")) f.state.session = { userId, sessionId };
        const h = f.headers(problem === "wrong-origin" ? { origin: "https://foreign.invalid" }
          : problem === "wrong-host" ? { host: "foreign.invalid", "x-forwarded-host": "seats.invalid" }
          : { "x-seats-csrf": problem === "missing-session-token" ? "" : "wrong-token" });
        const r = await f.app.inject({ method: "POST", url: `/v1/account-entry/${route}`, headers: h,
          payload: route === "start" ? startBody : verifyBody });
        assert.equal(r.statusCode, 403); assert.deepEqual(r.json(), unavailable); protectedResponse(r);
        assert.deepEqual(f.calls, ["session", "csrf"]); assert.equal(f.limited.length, 0);
        assert.deepEqual(f.begun, []); assert.deepEqual(f.verified, []);
      } finally { await f.app.close(); }
    });
  }
  test(`entry shared CSRF ${route} signed-in token uses actual helper identity`, async () => {
    const f = fixture(); f.state.session = { userId, sessionId };
    try {
      const r = await f.app.inject({ method: "POST", url: `/v1/account-entry/${route}`,
        headers: f.headers({ authorization: "Bearer untrusted" }), payload: route === "start" ? startBody : verifyBody });
      assert.equal(r.statusCode, 200); protectedResponse(r, route === "verify");
      assert.deepEqual(f.limited[0]!.currentSession, { userId, sessionId });
      assert.equal(f.state.resolverHeaders!.has("authorization"), false);
      assert.deepEqual(f.calls.slice(0, 3), ["session", "csrf", "rate"]);
    } finally { await f.app.close(); }
  });
  for (const field of ["userId", "session", "policy", "cookies", "verifiedAck", "allowAccountCreation"] as const) {
    test(`entry ${route} refuses DTO override ${field} before any effect`, async () => {
      const f = fixture();
      try {
        const r = await f.app.inject({ method: "POST", url: `/v1/account-entry/${route}`, headers: f.headers(),
          payload: { ...(route === "start" ? startBody : verifyBody), [field]: privateValue } });
        assert.equal(r.statusCode, 422); protectedResponse(r); assert.deepEqual(f.calls, []);
      } finally { await f.app.close(); }
    });
  }
  test(`entry ${route} captures validated body before session/rate awaits`, async () => {
    const f = fixture();
    try {
      f.state.onSession = request => {
        Object.assign(request.body as object, route === "start" ? { flow: "signup", phone: "+12025550999" } : { challengeId: userId, code: "999999" });
      };
      f.state.onRate = input => {
        Object.assign(input.request.body as object, route === "start" ? { flow: "signup", phone: "+12025550888" } : { challengeId: userId, code: "888888" });
      };
      const r = await f.app.inject({ method: "POST", url: `/v1/account-entry/${route}`, headers: f.headers(),
        payload: route === "start" ? startBody : verifyBody });
      assert.equal(r.statusCode, 200);
      assert.deepEqual(route === "start" ? f.begun : f.verified, [route === "start" ? startBody : verifyBody]);
      if (route === "verify") assert.equal("code" in f.limited[0]!, false);
    } finally { await f.app.close(); }
  });
}

for (const input of [{ flow: "other", phone }, { flow: "signin", phone: "12025550123" },
  { flow: "signin", phone: "+0123" }, { flow: "signin", phone: phone + " " },
  { flow: "signin", phone: "+" + "1".repeat(16) }, { challengeId: "bad", code: "123456" },
  { challengeId, code: "12345" }, { challengeId, code: "1234567" }, { challengeId, code: 123456 }]) {
  test(`entry bounded validation ${JSON.stringify(Object.keys(input))} ${typeof ("code" in input ? input.code : input.phone)} rejects`, async () => {
    const f = fixture();
    try {
      const route = "flow" in input ? "start" : "verify";
      const r = await f.app.inject({ method: "POST", url: `/v1/account-entry/${route}`, headers: f.headers(), payload: input });
      assert.equal(r.statusCode, 422); protectedResponse(r); assert.deepEqual(f.calls, []);
    } finally { await f.app.close(); }
  });
}

// what_bug_this_catches: only the trusted verified service result may hand off
// library cookies. Refusal/uncertainty/errors/absence never leak cookies or SDK body.
for (const branch of ["verified", "unavailable", "uncertain", "throw", "empty-cookies", "bad-cookie",
  "rate-denied", "rate-error", "missing-rate", "missing-service"] as const) {
  test(`entry verify cookie handoff ${branch}`, async () => {
    const f = fixture();
    try {
      if (branch === "unavailable" || branch === "uncertain") f.state.outcome = branch;
      f.state.verifyThrows = branch === "throw";
      if (branch === "empty-cookies") f.state.cookies = [];
      if (branch === "bad-cookie") f.state.cookies = ["bad=header\r\nInjected: true"];
      if (branch === "rate-denied") f.state.rate = "deny";
      if (branch === "rate-error") f.state.rateThrows = true;
      if (branch === "missing-rate") Reflect.deleteProperty(f.deps, "rateGate");
      if (branch === "missing-service") Reflect.deleteProperty(f.deps, "entry");
      const r = await f.app.inject({ method: "POST", url: "/v1/account-entry/verify", headers: f.headers(), payload: verifyBody });
      protectedResponse(r, branch === "verified");
      if (branch === "verified") {
        assert.equal(r.statusCode, 200); assert.deepEqual(r.json(), { status: "verified" });
        assert.deepEqual(r.headers["set-cookie"], cookies);
      } else { assert.equal(r.statusCode, 400); assert.deepEqual(r.json(), unavailable); }
      if (["rate-denied", "rate-error", "missing-rate", "missing-service"].includes(branch)) assert.deepEqual(f.verified, []);
    } finally { await f.app.close(); }
  });
}

test("entry verify awaits the committed-service result before forwarding cookies", async () => {
  const f = fixture(); let arrived!: () => void; let resume!: () => void;
  const atService = new Promise<void>(resolve => { arrived = resolve; });
  const released = new Promise<void>(resolve => { resume = resolve; });
  f.state.onVerify = async () => { arrived(); await released; };
  let sent = false; f.app.addHook("onSend", async () => { sent = true; });
  try {
    const pending = f.app.inject({ method: "POST", url: "/v1/account-entry/verify", headers: f.headers(), payload: verifyBody });
    // inject's thenable starts when observed; retain a real promise while waiting.
    const response = Promise.resolve(pending);
    await atService; assert.equal(sent, false); resume();
    const r = await response; assert.equal(r.statusCode, 200); assert.deepEqual(r.headers["set-cookie"], cookies);
  } finally { resume(); await f.app.close(); }
});

test("entry verify serialization hook error discards already-staged cookies", async () => {
  const f = fixture(); let failed = false;
  f.app.addHook("onSend", async request => {
    if (request.url === "/v1/account-entry/verify" && !failed) { failed = true; throw new Error(privateValue); }
  });
  try {
    const r = await f.app.inject({ method: "POST", url: "/v1/account-entry/verify", headers: f.headers(), payload: verifyBody });
    assert.equal(r.statusCode, 400); assert.deepEqual(r.json(), unavailable); protectedResponse(r);
  } finally { await f.app.close(); }
});

// what_bug_this_catches: a hook can fail AGAIN while the neutral error is sent.
// Fastify then selects its terminal error serializer; that path must not expose
// message/code/status/details, resurrect cookies or turn failure into success.
for (const route of ["start", "verify"] as const) for (const mode of ["once", "persistent"] as const) {
  for (const style of ["message", "structured"] as const) {
    test(`entry terminal serialization ${route} ${mode} ${style} stays private`, async () => {
      const f = fixture(); let hooks = 0;
      const cookieStages: unknown[] = [];
      f.app.addHook("onSend", async (_request, reply, payload) => {
        hooks++; cookieStages.push(reply.getHeader("set-cookie"));
        if (mode === "persistent" || hooks === 1) {
          const error = new Error(`${privateValue}:message:${hooks}`);
          if (style === "structured") Object.assign(error, { code: `PRIVATE-CODE-${hooks}`, statusCode: 503,
            details: { phone: "+12025550999", user: `PRIVATE-USER-${hooks}` } });
          throw error;
        }
        return payload;
      });
      try {
        const r = await f.app.inject({ method: "POST", url: `/v1/account-entry/${route}`, headers: f.headers(),
          payload: route === "start" ? startBody : verifyBody });
        assert.ok(r.statusCode >= 400, "error never becomes verified/start success");
        assert.ok(hooks >= 2, "hooks must still run for the error response");
        assert.deepEqual(r.json(), unavailable); protectedResponse(r);
        assert.equal(r.body.includes("PRIVATE-CODE"), false);
        assert.equal(r.body.includes("PRIVATE-USER"), false);
        if (route === "verify") assert.deepEqual(cookieStages[0], cookies);
        else assert.equal(cookieStages[0], undefined);
        assert.ok(cookieStages.slice(1).every(value => value === undefined), "staged cookies stay removed on repeated errors");
      } finally { await f.app.close(); }
    });
  }
}

for (const mode of ["malformed-json", "oversized", "missing-auth", "session-error"] as const) {
  test(`entry private generic errors ${mode}`, async () => {
    const f = fixture();
    try {
      if (mode === "missing-auth") Reflect.deleteProperty(f.deps, "auth");
      if (mode === "session-error") f.state.onSession = () => { throw new Error(privateValue); };
      const r = await f.app.inject({ method: "POST", url: "/v1/account-entry/start",
        headers: f.headers({ "content-type": "application/json" }), payload: mode === "malformed-json" ? '{"private":'
          : mode === "oversized" ? JSON.stringify({ ...startBody, private: privateValue.repeat(50) }) : JSON.stringify(startBody) });
      assert.ok(r.statusCode >= 400); assert.deepEqual(r.json(), unavailable); protectedResponse(r);
      assert.deepEqual(f.begun, []); assert.deepEqual(f.verified, []);
    } finally { await f.app.close(); }
  });
}

test("entry facade does not expose raw OTP, sign-out or join acceptance", async () => {
  const f = fixture();
  try {
    for (const url of ["/v1/auth/phone-number/verify", "/v1/auth/sign-out", "/v1/account-entry/accept-join"]) {
      const r = await f.app.inject({ method: "POST", url, headers: f.headers(), payload: verifyBody });
      assert.equal(r.statusCode, 404);
    }
    assert.deepEqual(f.calls, []);
  } finally { await f.app.close(); }
});
