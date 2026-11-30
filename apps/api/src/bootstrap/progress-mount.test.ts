/** Actual buildApp composition regressions. AuthContext/canonical-session/current-
 * purpose/progress core/transaction owner are real. ONLY SDK response and pg wire/
 * storage are scripted. No real SDK/PG/RLS/ACL/clock/concurrency/journey claim. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { FastifyRequest } from "fastify";
import type { Pool } from "pg";
import type { Tx } from "@seats/db";
import { createCanonicalSessionResolver } from "../platform/canonical-session.ts";
import type { createAuth, SeatsAuth } from "./auth.ts";
import type { ProgressRecorded } from "../../../../packages/domain/late/src/progress-observation.ts";
import { scriptedDb, ids, scope, before } from "../../../../packages/domain/late/src/postgres.fixture.ts";
import { buildApp } from "./routes.ts";
import { memberSessionRows } from "../../../../packages/domain/auth/test/member-session-fake.ts";

async function fixture(direction: "outbound" | "return" = "outbound") {
  const base = scriptedDb();
  let progress = 2, tenantVersion = 19;
  let events: Record<string, unknown>[] = [];
  let receipts: Record<string, { payload_digest: string; result: ProgressRecorded }> = {};
  let hook: ((sql: string) => void | Promise<void>) | undefined;
  let commitBarrier: (() => Promise<void>) | undefined;
  let capturedTx: Tx | undefined;
  const state = { active: true, riderActive: true, now: before, expires: "2026-10-19T00:00:00Z",
    lostCommit: false, sdkCalls: 0, commandBegins: 0, commandCommits: 0, commandRollbacks: 0,
    activeClients: 0, maxClients: 0, discarded: 0, failTag: "", anonymous: false };
  const calls: { sql: string; args: readonly unknown[] }[] = [];
  // This cast is solely the deliberately scripted external pg transport port,
  // NOT an AuthContext, resolver, Tx, grant or authority substitute.
  const pool = { async connect() {
    state.activeClients++; state.maxClients = Math.max(state.maxClients, state.activeClients);
    const original = await base.pool.connect();
    let saved = structuredClone({ progress, tenantVersion, events, receipts });
    let command = false, committed = false;
    return {
      release(error?: unknown) { state.activeClients--; if (error) state.discarded++; original.release(!!error); },
      async query(input: string | { text: string; values?: unknown[] }, given?: readonly unknown[]) {
        const sql = typeof input === "string" ? input : input.text;
        const args = given ?? (typeof input === "string" ? [] : input.values ?? []);
        calls.push({ sql, args });
        if (sql.startsWith("BEGIN ISOLATION")) { command = true; state.commandBegins++; saved = structuredClone({ progress, tenantVersion, events, receipts }); }
        if (command && sql === "COMMIT") {
          state.commandCommits++;
          committed = true; // model storage committing before its reply is lost
          if (commitBarrier) await commitBarrier();
          if (state.lostCommit) throw new Error("synthetic COMMIT response lost");
        }
        if (command && sql === "ROLLBACK") {
          state.commandRollbacks++;
          if (!committed) ({ progress, tenantVersion, events, receipts } = structuredClone(saved));
        }
        await hook?.(sql);
        const tag = /\/\* ([\w:-]+) \*\//.exec(sql)?.[1];
        if (tag && tag === state.failTag) throw new Error("synthetic storage unavailable");
        let rows: Record<string, unknown>[] | null = null;
        if (sql.includes("session:current")) rows = base.state.sourceCurrent && base.state.verifiedPhone
          && args[0] === ids.session && args[1] === ids.actor && args[2] === base.state.sessionToken
          ? [{ id: ids.session, user_id: ids.actor, expires_at: state.expires }] : [];
        if (sql === "SELECT clock_timestamp()::text AS at") rows = [{ at: state.now }];
        // The member-session classification every purpose-guarded route reads: an individual session.
        rows = memberSessionRows(sql, args, { principalId: String(base.state.actor ?? ids.actor), now: state.now, sessionExpiresAt: state.expires, live: base.state.sourceCurrent }) ?? rows;
        if (sql.includes("FROM identity_session") && !sql.includes("session:current")) rows = base.state.sourceCurrent
          && Date.parse(state.now) < Date.parse(state.expires) ? [{ id: ids.session, user_id: ids.actor, expires_at: state.expires }] : [];
        if (sql.includes("FROM membership m")) rows = [{ capabilities: ["member"], version: tenantVersion, membership_revision: "1" }];
        if (sql.includes("seats_authorize") && args[1] !== scope.tenantId) rows = [];
        if (tag === "progress:isolation") rows = [{ isolation: "read committed" }];
        if (tag === "progress-action:scope-lock") rows = args[0] === scope.tenantId && args[1] === scope.occurrenceId ? [{ occurrence_id: scope.occurrenceId }] : [];
        if (tag === "progress:source") rows = state.active && args[0] === scope.tenantId && args[1] === scope.occurrenceId
          && args[2] === ids.assignment && args[3] === direction && args[4] === ids.actor ? [{
            assignment_id: ids.assignment, route_id: ids.offer, request_id: ids.request, supply_offer_id: ids.supply,
            direction, driver_id: ids.actor, vehicle_id: ids.vehicle, plan_id: ids.plan, plan_revision: 1,
            occurrence_revision: 4, input_version: 7, progress_version: progress,
          }] : [];
        if (["progress:occurrence-lock", "progress:request-lock", "progress:supply-lock"].includes(tag ?? "")) rows = [];
        if (tag === "progress:members") rows = [{ person_id: ids.otherRequest, rider_active: state.riderActive }];
        if (tag === "progress:history") rows = structuredClone(events);
        if (tag === "progress:stop") rows = [0, 1].includes(Number(args[2])) ? [{ position: args[2] }] : [];
        if (tag === "progress:receipt") rows = receipts[String(args[2])] ? [structuredClone(receipts[String(args[2])]!)] : [];
        if (tag === "progress-action:receipt-exists") rows = receipts[String(args[2])] ? [{ command_id: args[2] }] : [];
        if (tag === "progress:advance") rows = args[4] === progress ? [{ progress_version: ++progress }] : [];
        if (tag === "progress:tenant-advance") rows = args[1] === tenantVersion ? [{ version: ++tenantVersion }] : [];
        // The read action re-reads the locked tenant version and the route's ordered stops on the same Tx.
        if (tag === "progress-action:read-version") rows = args[0] === scope.tenantId ? [{ version: tenantVersion }] : [];
        if (tag === "progress-action:read-stops") rows = args[0] === scope.tenantId ? [{ position: 1 }, { position: 2 }] : [];
        if (tag === "progress:append") {
          events.push({ command_id: args[6], actor_id: args[7], kind: args[8], stop_position: args[9], person_id: args[10],
            occurrence_revision: args[11], input_version: args[12], plan_revision: args[13], progress_version: args[14],
            authority_revision: args[15], recorded_at: before });
          rows = [{ command_id: args[6] }];
        }
        if (tag === "progress:receipt-write") {
          receipts[String(args[2])] = { payload_digest: String(args[3]), result: JSON.parse(String(args[4])) as ProgressRecorded };
          rows = [{ command_id: args[2] }];
        }
        return rows === null ? original.query(sql, args) : { rows };
      },
    };
  } } as unknown as Pool;
  // Only the SDK transport port is scripted; real canonical-session calls it,
  // validates options + stored token/phone/DB clock, and owns private provenance.
  const sdk = { options: { secret: "synthetic-composition-only-secret-2026", session: { deferSessionRefresh: true, cookieCache: { enabled: false } } },
    api: { async getSession(input: { headers: Headers }) {
      state.sdkCalls++;
      assert.equal(input.headers.get("authorization"), null);
      return Response.json(state.anonymous || input.headers.get("cookie") !== "seats=original" ? null : {
        session: { id: ids.session, userId: ids.actor, token: "synthetic-original" }, user: { id: ids.actor },
      });
    } },
  } as unknown as ReturnType<typeof createAuth>;
  const resolver = createCanonicalSessionResolver({ pool, makeAuth: () => sdk });
  const app = await buildApp({ pool, clock: { now: () => new Date(before) },
    auth: sdk as SeatsAuth, sessionResolver: resolver, publicOrigin: "https://seats.test", requiredMigrations: [] });
  const auth = app.seatsAuth;
  // Instrument the genuine decorated context; never substitute identity/grants.
  const currentSession = auth.currentSession;
  const requests: FastifyRequest[] = [];
  auth.currentSession = async (tx, request) => { capturedTx = tx; requests.push(request); return currentSession(tx, request); };
  const headers = { host: "seats.test", origin: "https://seats.test", cookie: "seats=original",
    "x-seats-ward": ids.tenant, "x-seats-csrf": auth.csrfToken({ userId: ids.actor, sessionId: ids.session }) };
  const url = `/v1/late/occurrences/${ids.occurrence}/assignments/${ids.assignment}/progress`;
  const body = () => ({ command_id: ids.command, expected_version: 19, tenant_context: ids.tenant,
    payload: { direction: direction as string, occurrence_revision: 4, input_version: 7, progress_version: 2, plan_revision: 1,
      action: { kind: "arrived", stopPosition: 0 } } });
  const post = (payload = body(), extra: Record<string, string> = {}, target = url) => app.inject({ method: "POST", url: target, headers: { ...headers, ...extra }, payload });
  const get = (extra: Record<string, string> = {}, target = `${url}?direction=${direction}`) => app.inject({ method: "GET", url: target, headers: { ...headers, ...extra } });
  return { app, pool, auth, resolver, state, base, calls, requests, headers, url, body, post, get,
    events: () => events, progress: () => progress, tenant: () => tenantVersion, receipts: () => receipts,
    advanceTenant: () => { tenantVersion++; },
    tx: () => { assert.ok(capturedTx); return capturedTx; },
    hook: (fn: typeof hook) => { hook = fn; }, barrier: (fn: typeof commitBarrier) => { commitBarrier = fn; } };
}

// what_bug_this_catches: standalone handlers can pass while production buildApp
// omits the route, passes a second auth context, or lets root hooks alter it.
test("buildApp mounts both progress methods and retains existing routes/legacy denial", async t => {
  const f = await fixture(); t.after(() => f.app.close()); await f.app.ready();
  const route = "/v1/late/occurrences/:occurrenceId/assignments/:assignmentId/progress";
  for (const method of ["GET", "POST"] as const) assert.ok(f.app.hasRoute({ method, url: route }));
  for (const [method, url] of [["POST", "/v1/demand/requests"], ["GET", "/v1/demand/occurrences"],
    ["POST", "/v1/auth/sign-out"], ["GET", "/v1/health"], ["GET", "/v1/ready"]] as const)
    assert.ok(f.app.hasRoute({ method, url }), `${method} ${url}`);
  assert.equal((await f.app.inject("/v1/health")).statusCode, 200);
  const raw = await f.app.inject("/v1/auth/get-session");
  assert.equal(raw.statusCode, 403); assert.equal(raw.headers["cache-control"], "no-store");
  assert.equal(raw.headers["set-cookie"], undefined);
});

test("mounted POST shares root cached original identity/pool and GET remains unqualified", async t => {
  const f = await fixture(); t.after(() => f.app.close());
  const result = await f.post(); assert.equal(result.statusCode, 201, result.body);
  assert.equal(f.state.sdkCalls, 1); assert.equal(f.state.commandBegins, 1); assert.equal(f.state.commandCommits, 1);
  assert.equal(f.state.maxClients, 1); assert.ok(f.requests.length >= 4);
  assert.ok(f.requests.every(r => r === f.requests[0]));
  const read = await f.get(); assert.equal(read.statusCode, 200, read.body);
  assert.equal(read.json().qualification, "unqualified"); assert.equal(read.json().qualifiedBounds, null);
  assert.equal(read.json().people[0].latest, "unknown"); assert.equal(read.headers["cache-control"], "no-store");
  assert.equal(read.headers["set-cookie"], undefined); assert.doesNotMatch(read.body, /synthetic-original|token|cookie/);
});

for (const failure of ["anonymous", "bearer-only", "csrf", "origin", "host", "ward-header", "foreign-tenant", "foreign-assignment", "driver"] as const) {
  // what_bug_this_catches: full root CSRF and tenant hooks must not be bypassed by the new mount.
  test(`mounted original-request authority denies ${failure} with no protected effects`, async t => {
    const f = await fixture(); t.after(() => f.app.close()); const body = f.body(); let url = f.url;
    const extra: Record<string, string> = {};
    if (failure === "anonymous") f.state.anonymous = true;
    if (failure === "bearer-only") { extra.cookie = ""; extra.authorization = "Bearer synthetic-original"; }
    if (failure === "csrf") extra["x-seats-csrf"] = "wrong";
    if (failure === "origin") extra.origin = "https://other.test";
    if (failure === "host") extra.host = "other.test";
    if (failure === "ward-header") extra["x-seats-ward"] = ids.otherRequest;
    if (failure === "foreign-tenant") { body.tenant_context = ids.otherRequest; extra["x-seats-ward"] = ids.otherRequest; }
    if (failure === "foreign-assignment") url = url.replace(ids.assignment, ids.otherAssignment);
    if (failure === "driver") f.base.state.actor = ids.otherRequest;
    const denied = await f.post(body, extra, url); assert.ok([401, 403].includes(denied.statusCode), denied.body);
    assert.equal(f.events().length, 0); assert.equal(f.progress(), 2); assert.equal(f.tenant(), 19);
    assert.equal(Object.keys(f.receipts()).length, 0);
    // A denied result may confirm a read-only transaction; it must never write protected state.
    assert.ok(!f.calls.some(c => /progress:(append|advance|tenant-advance|receipt-write)/.test(c.sql)));
    assert.equal(denied.headers["cache-control"], "no-store"); assert.equal(denied.headers["set-cookie"], undefined);
    assert.doesNotMatch(denied.body, /synthetic-original|stack|SELECT|token|cookie/);
  });
}

for (const failure of ["malformed", "content-type", "body-size", "schema"] as const) {
  // what_bug_this_catches: parser errors happen before handlers; final root policy can replace their headers/body.
  test(`actual root composition returns neutral no-store ${failure} errors`, async t => {
    const f = await fixture(); t.after(() => f.app.close());
    const headers = { ...f.headers, "content-type": failure === "content-type" ? "application/x-private" : "application/json" };
    const payload = failure === "malformed" ? "{" : failure === "body-size" ? '"' + "x".repeat(1100000) + '"' : failure === "schema" ? "{}" : "private parser input";
    const response = await f.app.inject({ method: "POST", url: f.url, headers, payload });
    assert.ok([400, 413, 415, 422].includes(response.statusCode), response.body);
    assert.deepEqual(response.json(), { error: "invalid_request" });
    assert.equal(response.headers["cache-control"], "no-store"); assert.equal(response.headers["set-cookie"], undefined);
    assert.equal(f.state.commandBegins, 0); assert.equal(f.events().length, 0);
  });
}

test("mounted receipt replay preserves original version and changed digest conflicts", async t => {
  const f = await fixture(); t.after(() => f.app.close()); assert.equal((await f.post()).statusCode, 201);
  const retry = await f.post(); assert.equal(retry.statusCode, 200, retry.body); assert.equal(retry.json().replay, true);
  const changed = f.body(); changed.payload.action.stopPosition = 1;
  assert.equal((await f.post(changed)).statusCode, 409); assert.equal(f.events().length, 1);
  assert.equal(f.progress(), 3); assert.equal(f.tenant(), 20);
});

for (const field of ["expected_version", "occurrence_revision", "input_version", "progress_version", "plan_revision"] as const) {
  test(`mounted stale ${field} cannot append`, async t => {
    const f = await fixture(); t.after(() => f.app.close()); const body = f.body();
    if (field === "expected_version") body.expected_version++; else body.payload[field]++;
    assert.equal((await f.post(body)).statusCode, 409); assert.equal(f.events().length, 0);
    assert.equal(f.progress(), 2); assert.equal(f.tenant(), 19);
  });
}

for (const mutation of ["token-rotation", "session-revoked", "session-expired"] as const) {
  // what_bug_this_catches: after-write authority loss must roll back event, receipt and both revisions.
  test(`mounted post-write ${mutation} rolls back without successful COMMIT`, async t => {
    const f = await fixture(); t.after(() => f.app.close());
    f.hook(sql => { if (!sql.includes("progress:receipt-write")) return;
      if (mutation === "token-rotation") f.base.state.sessionToken = "rotated-under-same-ids";
      if (mutation === "session-revoked") f.base.state.sourceCurrent = false;
      if (mutation === "session-expired") f.state.now = f.state.expires;
    });
    const response = await f.post(); assert.ok([401, 403, 503].includes(response.statusCode), response.body);
    assert.equal(f.state.commandCommits, 0); assert.equal(f.state.commandRollbacks, 1);
    assert.equal(f.events().length, 0); assert.equal(Object.keys(f.receipts()).length, 0);
    assert.equal(f.progress(), 2); assert.equal(f.tenant(), 19);
  });
}

test("expiry after simulated scope-lock wait denies before an append", async t => {
  const f = await fixture(); t.after(() => f.app.close());
  f.hook(async sql => { if (sql.includes("progress-action:scope-lock")) { await Promise.resolve(); f.state.now = f.state.expires; } });
  assert.equal((await f.post()).statusCode, 403); assert.equal(f.events().length, 0);
  assert.equal(f.state.commandCommits, 0); assert.equal(f.state.commandRollbacks, 1);
});

test("mounted POST waits for COMMIT confirmation before exposing success", async t => {
  const f = await fixture(); t.after(() => f.app.close()); let entered!: () => void, release!: () => void;
  const arrived = new Promise<void>(r => { entered = r; }); const gate = new Promise<void>(r => { release = r; });
  f.barrier(async () => { entered(); await gate; }); let settled = false;
  const response = Promise.resolve(f.post()).then(r => { settled = true; return r; });
  try { await arrived; assert.equal(settled, false); assert.equal(f.state.commandCommits, 1); }
  finally { release(); }
  assert.equal((await response).statusCode, 201);
});

test("mounted uncertain COMMIT discards connection and never silently retries", async t => {
  const f = await fixture(); t.after(() => f.app.close()); f.state.lostCommit = true;
  const response = await f.post(); assert.equal(response.statusCode, 503);
  assert.deepEqual(response.json(), { family: "temporarily_unavailable" });
  assert.equal(f.state.commandBegins, 1); assert.equal(f.state.commandCommits, 1); assert.equal(f.state.discarded, 1);
  assert.equal(f.events().length, 1); assert.equal(f.events()[0]?.command_id, ids.command);
  f.state.lostCommit = false; const retry = await f.post(); assert.equal(retry.statusCode, 200); assert.equal(retry.json().replay, true);
  assert.equal(f.events().length, 1);
});

test("return progress remains an explicit independent observation without release or notices", async t => {
  const f = await fixture("return"); t.after(() => f.app.close()); const response = await f.post();
  assert.equal(response.statusCode, 201, response.body); assert.equal(response.json().direction, "return");
  assert.equal((await f.get({}, `${f.url}?direction=outbound`)).statusCode, 403);
  assert.equal((await f.get()).json().qualifiedBounds, null);
  assert.ok(!f.calls.some(c => /UPDATE\s+(request_leg|dispatch_assignment_leg)|INSERT INTO domain_outbox|attendance/i.test(c.sql)));
});
