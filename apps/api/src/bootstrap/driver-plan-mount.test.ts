/** Actual buildApp, canonical session resolver/AuthContext/current purpose and
 * publication reader. Only external SDK response and pg wire/storage scripted.
 * No real SDK/PostgreSQL/RLS/browser or mounted DOM/journey evidence. */
import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "pg";
import type { FastifyRequest } from "fastify";
import { createCanonicalSessionResolver } from "../platform/canonical-session.ts";
import type { createAuth } from "./auth.ts";
import { buildApp } from "./routes.ts";
import { scriptedDb, ids, before } from "../../../../packages/domain/late/src/postgres.fixture.ts";

async function fixture(mutateOptions = false) {
  const base = scriptedDb();
  const state = { now: before, expires: "2026-10-19T00:00:00Z", noPlan: false, empty: false, missingHeader: false,
    racedPlan: false, racedInput: false, failPublication: false, expireAfterHeader: false, revokeAfterHeader: false,
    sdkCalls: 0, factoryCalls: 0, publicationReads: 0, connects: 0, activeClients: 0, maxClients: 0, poisonConnects: 0 };
  const calls: { sql: string; args: readonly unknown[]; clientId: number }[] = [];
  // Deliberately scripted external pg transport only; no authority/context/grant cast.
  const pool = { async connect() {
    const original = await base.pool.connect(), clientId = ++state.connects;
    state.activeClients++; state.maxClients = Math.max(state.maxClients, state.activeClients);
    return { release(error?: unknown) { state.activeClients--; original.release(!!error); },
      async query(input: string | { text: string; values?: unknown[] }, supplied?: readonly unknown[]) {
        const sql = typeof input === "string" ? input : input.text, args = supplied ?? (typeof input === "string" ? [] : input.values ?? []);
        calls.push({ sql, args, clientId }); let rows: Record<string, unknown>[] | null = null;
        if (sql.includes("session:current")) rows = base.state.sourceCurrent && base.state.verifiedPhone
          && args[0] === ids.session && args[1] === ids.actor && args[2] === base.state.sessionToken
          ? [{ id: ids.session, user_id: ids.actor, expires_at: state.expires }] : [];
        else if (sql === "SELECT clock_timestamp()::text AS at") rows = [{ at: state.now }];
        else if (sql.includes("FROM identity_session")) rows = base.state.sourceCurrent && Date.parse(state.now) < Date.parse(state.expires)
          ? [{ id: ids.session, user_id: ids.actor, expires_at: state.expires }] : [];
        else if (sql.includes("seats_authorize") && args[1] !== ids.tenant) rows = [];
        else if (sql.includes("AS tenant_id") && sql.includes("AS actor_id")) rows = [{ tenant_id: ids.tenant, actor_id: ids.actor }];
        else if (sql.includes("SELECT o.publication_revision")) {
          state.publicationReads++;
          if (state.failPublication) throw Error("synthetic pg publication failure");
          rows = [{ publication_revision: state.noPlan ? 0 : 2, input_version: 7, plan_id: state.noPlan || state.missingHeader ? null : ids.plan,
            result: state.noPlan || state.missingHeader ? null : { unmet: [{ legId: "foreign:return", reason: "private-cause", owner: "leaders" }] } }];
          if (state.expireAfterHeader) state.now = state.expires;
          if (state.revokeAfterHeader) base.state.sourceCurrent = false;
        }
        else if (sql.includes("FROM dispatch_assignment_leg a")) {
          assert.deepEqual(args.slice(3), ["driver", [ids.actor]], "own person must be server-derived through real canonical authority");
          rows = state.empty ? [] : [{ request_id: ids.request, direction: "outbound", driver_person_id: ids.actor,
            route_id: ids.offer, assignment_id: ids.assignment, ack_status: "not_acknowledged" }];
        }
        else if (sql.includes("SELECT publication_revision,input_version")) rows = [{ publication_revision: state.racedPlan ? 3 : 2, input_version: state.racedInput ? 8 : 7 }];
        return rows === null ? original.query(sql, args) : { rows };
      } };
  } } as unknown as Pool;
  // External SDK boundary only. Canonical resolver still owns credential/token
  // provenance, role/isolation fence, stored phone/session and DB-clock checks.
  const sdk = { options: { secret: "synthetic-driver-root-only-secret-2026", session: { deferSessionRefresh: true, cookieCache: { enabled: false } } },
    api: { async getSession(input: { headers: Headers; method: string; query: { disableCookieCache: boolean; disableRefresh: boolean }; asResponse: boolean }) {
      state.sdkCalls++; assert.equal(input.headers.get("authorization"), null);
      assert.equal(input.method, "GET"); assert.equal(input.asResponse, true); assert.deepEqual(input.query, { disableCookieCache: true, disableRefresh: true });
      return Response.json(input.headers.get("cookie") !== "seats=original" ? null : {
        session: { id: ids.session, userId: ids.actor, token: "synthetic-original" }, user: { id: ids.actor },
      }, { headers: { "set-cookie": "synthetic-discarded-cookie=never-forward" } });
    } },
  } as unknown as ReturnType<typeof createAuth>;
  const resolver = createCanonicalSessionResolver({ pool, makeAuth(input) { state.factoryCalls++; assert.equal(input.kind, "session-read"); return sdk; } });
  const options = { pool, clock: { now: () => new Date(before) }, auth: sdk, sessionResolver: resolver,
    publicOrigin: "https://seats.test", requiredMigrations: [] };
  const building = buildApp(options);
  if (mutateOptions) options.pool = { async connect() { state.poisonConnects++; throw Error("reconstructed pool must not be used"); } } as unknown as Pool;
  const app = await building;
  const auth = app.seatsAuth, originalCurrent = auth.currentSession, requests: FastifyRequest[] = [];
  // Observe and delegate the genuine decorated context; never replace its authority.
  auth.currentSession = async (tx, request) => { requests.push(request); return originalCurrent(tx, request); };
  const url = `/v1/dispatch/occurrences/${ids.occurrence}/driver-plan`;
  const headers = { host: "seats.test", cookie: "seats=original", "x-seats-ward": ids.tenant };
  const get = (extra: Record<string, string> = {}, suffix = "") => app.inject({ method: "GET", url: url + suffix, headers: { ...headers, ...extra } });
  return { app, auth, resolver, pool, state, base, calls, requests, get, url, headers };
}

test("actual buildApp adds driver read exactly once and preserves progress/requester/health and raw-auth denial", async t => {
  // what_bug_this_catches: standalone plugin tests pass even when production omits or wrongly mounts it.
  const f = await fixture(); t.after(() => f.app.close()); await f.app.ready();
  assert.ok(f.app.hasRoute({ method: "GET", url: "/v1/dispatch/occurrences/:occurrenceId/driver-plan" }));
  for (const [method, url] of [["GET", "/v1/late/occurrences/:occurrenceId/assignments/:assignmentId/progress"],
    ["POST", "/v1/late/occurrences/:occurrenceId/assignments/:assignmentId/progress"], ["POST", "/v1/demand/requests"],
    ["GET", "/v1/demand/occurrences"], ["POST", "/v1/auth/sign-out"], ["GET", "/v1/health"], ["GET", "/v1/ready"]] as const)
    assert.ok(f.app.hasRoute({ method, url }), `${method} ${url}`);
  assert.equal((await f.app.inject("/v1/health")).statusCode, 200);
  const raw = await f.app.inject("/v1/auth/get-session"); assert.equal(raw.statusCode, 403); assert.equal(raw.headers["cache-control"], "no-store");
  assert.equal(raw.headers["set-cookie"], undefined); assert.equal(f.state.sdkCalls, 0);
});

test("mounted driver publication uses original pool and request through real canonical context/purpose/reader", async t => {
  const f = await fixture(true); t.after(() => f.app.close()); const response = await f.get();
  assert.equal(response.statusCode, 200, response.body); assert.deepEqual(response.json(), { occurrenceId: ids.occurrence,
    plan: { kind: "published", planId: ids.plan, planRevision: "2", inputVersion: "7", legs: [
      { assignmentId: ids.assignment, direction: "outbound", planRevision: "2", ackStatus: "not_acknowledged" },
    ] } });
  assert.equal(f.state.poisonConnects, 0); assert.equal(f.state.sdkCalls, 1); assert.equal(f.state.factoryCalls, 1); assert.equal(f.state.maxClients, 1);
  assert.ok(f.requests.length >= 4); assert.ok(f.requests.every(request => request === f.requests[0]));
  const publicationCall = f.calls.find(call => call.sql.includes("SELECT o.publication_revision")); assert.ok(publicationCall);
  assert.ok(f.calls.some(call => call.clientId === publicationCall.clientId && call.sql.includes("seats_lock_current_authority")));
  assert.equal(response.headers["cache-control"], "no-store"); assert.equal(response.headers["set-cookie"], undefined);
  assert.doesNotMatch(response.body, /synthetic-original|token|cookie|requestId|driverPersonId|routeId|private-cause|unmet/);
});

test("mounted valid no-plan and no-own-assignment remain distinct from unavailable", async t => {
  const f = await fixture(); t.after(() => f.app.close()); f.state.noPlan = true;
  const noPlan = await f.get(); assert.equal(noPlan.statusCode, 200); assert.deepEqual(noPlan.json().plan, { kind: "no_plan", planRevision: "0", inputVersion: "7" });
  f.state.noPlan = false; f.state.empty = true; const empty = await f.get(); assert.equal(empty.statusCode, 200); assert.deepEqual(empty.json().plan.legs, []);
});

for (const scenario of ["anonymous", "bearer-only", "foreign-ward", "expired", "unverified-phone"] as const) {
  test(`real canonical mounted read denies ${scenario} before publication`, async t => {
    const f = await fixture(); t.after(() => f.app.close()); const extra: Record<string, string> = {};
    if (scenario === "anonymous") extra.cookie = "";
    if (scenario === "bearer-only") { extra.cookie = ""; extra.authorization = "Bearer synthetic-original"; }
    if (scenario === "foreign-ward") extra["x-seats-ward"] = ids.otherRequest;
    if (scenario === "expired") f.state.expires = before;
    if (scenario === "unverified-phone") f.base.state.verifiedPhone = false;
    const response = await f.get(extra); assert.equal(response.statusCode, scenario === "foreign-ward" ? 403 : 401, response.body);
    assert.equal(f.state.publicationReads, 0); assert.equal(response.headers["cache-control"], "no-store"); assert.equal(response.headers["set-cookie"], undefined);
    assert.doesNotMatch(response.body, /planRevision|assignmentId|synthetic-original|SELECT|token|cookie/);
  });
}

for (const scenario of ["missing-header", "plan-race", "input-race", "storage-error"] as const) {
  test(`actual root preserves retryable503 for ${scenario} with valid original authority`, async t => {
    const f = await fixture(); t.after(() => f.app.close()); f.state.missingHeader = scenario === "missing-header";
    f.state.racedPlan = scenario === "plan-race"; f.state.racedInput = scenario === "input-race"; f.state.failPublication = scenario === "storage-error";
    const response = await f.get(); assert.equal(response.statusCode, 503, response.body); assert.deepEqual(response.json(), { family: "temporarily_unavailable" });
    assert.equal(response.headers["cache-control"], "no-store"); assert.equal(response.headers["set-cookie"], undefined);
    assert.doesNotMatch(response.body, /planRevision|assignmentId|synthetic-original|SELECT|token|cookie/);
  });
}

for (const loss of ["expiry", "revocation"] as const) {
  test(`actual canonical original-session ${loss} after missing metadata remains403`, async t => {
    const f = await fixture(); t.after(() => f.app.close()); f.state.missingHeader = true;
    f.state.expireAfterHeader = loss === "expiry"; f.state.revokeAfterHeader = loss === "revocation";
    const response = await f.get(); assert.equal(response.statusCode, 403, response.body); assert.deepEqual(response.json(), { family: "forbidden" });
    assert.equal(response.headers["cache-control"], "no-store"); assert.equal(response.headers["set-cookie"], undefined);
  });
}

test("root/router errors and client driver/audience selectors stay neutral no-store before SDK/protected reads", async t => {
  const f = await fixture(); t.after(() => f.app.close());
  for (const suffix of [`?driverId=${ids.otherRequest}`, "?audience=leader"]) {
    const response = await f.get({}, suffix); assert.equal(response.statusCode, 422); assert.equal(response.headers["cache-control"], "no-store");
    assert.doesNotMatch(response.body, /10000000|planRevision/);
  }
  const malformed = await f.app.inject({ method: "GET", url: f.url.replace(ids.occurrence, "%ZZ"), headers: f.headers });
  assert.equal(malformed.statusCode, 422); assert.deepEqual(malformed.json(), { error: "invalid_request" });
  assert.equal(malformed.headers["cache-control"], "no-store"); assert.equal(malformed.headers["set-cookie"], undefined);
  assert.equal(f.state.sdkCalls, 0); assert.equal(f.state.publicationReads, 0);
});
