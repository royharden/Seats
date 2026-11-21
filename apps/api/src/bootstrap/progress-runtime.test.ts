import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify, { type FastifyRequest } from "fastify";
import type { Pool } from "pg";
import type { Tx } from "@seats/db";
import { createCanonicalSessionResolver, SessionUnavailable } from "../platform/canonical-session.ts";
import { createAuthContext } from "../platform/session.ts";
import type { createAuth, SeatsAuth } from "./auth.ts";
import { createOriginalRequestProgressActions, type ProgressWriteInput } from "./progress-runtime.ts";
import { registerProgressRoutes } from "../routes/late/progress.ts";
import { lateTransaction, pgLatePool, withConfirmedLateTransaction } from "../../../../packages/domain/late/src/postgres.ts";
import { authorizeCurrentPurpose, recheckCurrentPurpose, type CurrentPurposeGrant } from "../../../../packages/domain/auth/src/current-purpose.ts";
import { scriptedDb, ids, scope, before } from "../../../../packages/domain/late/src/postgres.fixture.ts";
import type { ProgressRecorded } from "../../../../packages/domain/late/src/progress-observation.ts";
import { createDriverProgressSource, type ProgressAction } from "../../../web/src/features/driver/progress-source.ts";

// Real AuthContext, canonical-session private credential realm, current-purpose,
// progress core and confirmed late owner. ONLY SDK HTTP response and pg wire/
// storage below are synthetic. No PostgreSQL/RLS/ACL/concurrency claim.
function fixture(direction: "outbound" | "return" = "outbound") {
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
        if (tag === "progress-action:read-stops") rows = [{ position: 0 }, { position: 1 }];
        if (tag === "progress-action:read-version") rows = [{ version: tenantVersion }];
        if (tag === "progress:receipt") rows = receipts[String(args[2])] ? [structuredClone(receipts[String(args[2])]!)] : [];
        if (tag === "progress-action:receipt-exists") rows = receipts[String(args[2])] ? [{ command_id: args[2] }] : [];
        if (tag === "progress:advance") rows = args[4] === progress ? [{ progress_version: ++progress }] : [];
        if (tag === "progress:tenant-advance") rows = args[1] === tenantVersion ? [{ version: ++tenantVersion }] : [];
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
  const sdk = { options: { session: { deferSessionRefresh: true, cookieCache: { enabled: false } } },
    api: { async getSession(input: { headers: Headers }) {
      state.sdkCalls++;
      assert.equal(input.headers.get("authorization"), null);
      return Response.json(state.anonymous || input.headers.get("cookie") !== "seats=original" ? null : {
        session: { id: ids.session, userId: ids.actor, token: "synthetic-original" }, user: { id: ids.actor },
      });
    } },
  } as unknown as ReturnType<typeof createAuth>;
  const resolver = createCanonicalSessionResolver({ pool, makeAuth: () => sdk });
  const auth = createAuthContext({ auth: sdk as SeatsAuth, resolver, publicOrigin: "https://seats.test", secret: "synthetic-test-secret" });
  // Instrument the real method without replacing its result/authority or Tx.
  const currentSession = auth.currentSession;
  const requests: FastifyRequest[] = [];
  auth.currentSession = async (tx, request) => { capturedTx = tx; requests.push(request); return currentSession(tx, request); };
  const ports = { pool, auth };
  const actions = createOriginalRequestProgressActions(ports);
  const app = Fastify();
  registerProgressRoutes(app, actions);
  const headers = { host: "seats.test", origin: "https://seats.test", cookie: "seats=original",
    "x-seats-ward": ids.tenant, "x-seats-csrf": auth.csrfToken({ userId: ids.actor, sessionId: ids.session }) };
  const url = `/v1/late/occurrences/${ids.occurrence}/assignments/${ids.assignment}/progress`;
  const body = () => ({ command_id: ids.command, expected_version: 19, tenant_context: ids.tenant,
    payload: { direction: direction as string, occurrence_revision: 4, input_version: 7, progress_version: 2, plan_revision: 1,
      action: { kind: "arrived", stopPosition: 0 } } });
  const post = (payload = body(), extra: Record<string, string> = {}, target = url) => app.inject({ method: "POST", url: target, headers: { ...headers, ...extra }, payload });
  const get = (extra: Record<string, string> = {}, target = `${url}?direction=${direction}`) => app.inject({ method: "GET", url: target, headers: { ...headers, ...extra } });
  return { app, actions, ports, pool, auth, resolver, state, base, calls, requests, headers, url, body, post, get,
    events: () => events, progress: () => progress, tenant: () => tenantVersion, receipts: () => receipts,
    advanceTenant: () => { tenantVersion++; },
    tx: () => { assert.ok(capturedTx); return capturedTx; },
    hook: (fn: typeof hook) => { hook = fn; }, barrier: (fn: typeof commitBarrier) => { commitBarrier = fn; } };
}

// what_bug_this_catches: real private-token request authority survives its own
// tenant increment, but explicit reports still cannot qualify a remaining route.
test("original cookie action commits once, self-advance is allowed, read stays unqualified", async t => {
  const f = fixture(); t.after(() => f.app.close());
  const result = await f.post(); assert.equal(result.statusCode, 201, result.body);
  assert.equal(result.json().commandId, ids.command); assert.equal(f.progress(), 3); assert.equal(f.tenant(), 20);
  assert.equal(f.state.commandBegins, 1); assert.equal(f.state.commandCommits, 1); assert.equal(f.state.maxClients, 1);
  assert.ok(f.requests.length >= 4 && f.requests.every(r => r === f.requests[0]));
  const read = await f.get(); assert.equal(read.statusCode, 200, read.body);
  assert.equal(read.json().qualification, "unqualified"); assert.equal(read.json().qualifiedBounds, null);
  assert.equal(read.json().people[0].latest, "unknown"); assert.equal(read.headers["cache-control"], "no-store");
  assert.ok(!read.body.includes("synthetic-original"));
});

test("exact HTTP retry preserves original command and stale expected tenant version; changed action conflicts", async t => {
  const f = fixture(); t.after(() => f.app.close());
  assert.equal((await f.post()).statusCode, 201);
  const retry = await f.post(); assert.equal(retry.statusCode, 200, retry.body); assert.equal(retry.json().replay, true);
  const changed = f.body(); changed.payload.action.stopPosition = 1;
  assert.equal((await f.post(changed)).statusCode, 409); assert.equal(f.events().length, 1); assert.equal(f.tenant(), 20);
});

test("stale tenant without a receipt stops before protected progress source/effects", async t => {
  const f = fixture(); t.after(() => f.app.close()); const body = f.body(); body.expected_version = 18;
  const result = await f.post(body); assert.equal(result.statusCode, 409, result.body);
  assert.equal(f.events().length, 0); assert.ok(!f.calls.some(c => c.sql.includes("progress:source")));
});

for (const mutation of ["token-rotation", "phone-unverified", "session-revoked", "session-expired", "assignment-revoked", "actor-relinked"] as const) {
  test(`awaited ${mutation} after receipt cannot commit effects or leak a success`, async t => {
    const f = fixture(); t.after(() => f.app.close());
    f.hook(sql => { if (!sql.includes("progress:receipt-write")) return;
      if (mutation === "token-rotation") f.base.state.sessionToken = "rotated-under-same-ids";
      if (mutation === "phone-unverified") f.base.state.verifiedPhone = false;
      if (mutation === "session-revoked") f.base.state.sourceCurrent = false;
      if (mutation === "session-expired") f.state.now = f.state.expires;
      if (mutation === "assignment-revoked") f.state.active = false;
      if (mutation === "actor-relinked") f.base.state.actor = ids.otherRequest;
    });
    const result = await f.post(); assert.ok([401, 403, 503].includes(result.statusCode), result.body);
    assert.equal(f.state.commandCommits, 0); assert.equal(f.state.commandRollbacks, 1);
    assert.equal(f.progress(), 2); assert.equal(f.tenant(), 19); assert.equal(f.events().length, 0);
    assert.equal(Object.keys(f.receipts()).length, 0); assert.equal(result.headers["cache-control"], "no-store");
  });
}

for (const fault of ["progress:append", "progress:receipt-write"] as const) {
  test(`storage ${fault} failure rolls back source revision and receipt`, async t => {
    const f = fixture(); t.after(() => f.app.close()); f.state.failTag = fault;
    assert.equal((await f.post()).statusCode, 503); assert.equal(f.events().length, 0); assert.equal(f.progress(), 2);
    assert.equal(f.tenant(), 19); assert.equal(Object.keys(f.receipts()).length, 0);
  });
}

for (const failure of ["anonymous", "bearer-only", "csrf", "origin", "host", "ward-header", "foreign-tenant", "foreign-assignment", "foreign-occurrence", "direction", "driver", "inactive", "inactive-rider", "stale-input"] as const) {
  test(`actual request/current stored authority refuses ${failure}`, async t => {
    const f = fixture(); t.after(() => f.app.close()); const body = f.body(); let target = f.url;
    const extra: Record<string, string> = {};
    if (failure === "anonymous") f.state.anonymous = true;
    if (failure === "bearer-only") { extra.cookie = ""; extra.authorization = "Bearer synthetic-original"; }
    if (failure === "csrf") extra["x-seats-csrf"] = "wrong";
    if (failure === "origin") extra.origin = "https://other.test";
    if (failure === "host") extra.host = "other.test";
    if (failure === "ward-header") extra["x-seats-ward"] = ids.otherRequest;
    if (failure === "foreign-tenant") { body.tenant_context = ids.otherRequest; extra["x-seats-ward"] = ids.otherRequest; }
    if (failure === "foreign-assignment") target = target.replace(ids.assignment, ids.otherAssignment);
    if (failure === "foreign-occurrence") target = target.replace(ids.occurrence, ids.otherRequest);
    if (failure === "direction") body.payload.direction = "return";
    if (failure === "driver") f.base.state.actor = ids.otherRequest;
    if (failure === "inactive") f.state.active = false;
    if (failure === "inactive-rider") f.state.riderActive = false;
    if (failure === "stale-input") body.payload.input_version++;
    const result = await f.post(body, extra, target); assert.ok([401, 403, 409].includes(result.statusCode), result.body);
    assert.equal(f.events().length, 0); assert.equal(f.progress(), 2);
  });
}

test("read is current-only and rejects inactive assignment, wrong direction and foreign scope", async t => {
  const f = fixture(); t.after(() => f.app.close()); assert.equal((await f.post()).statusCode, 201);
  assert.equal((await f.get({}, `${f.url}?direction=return`)).statusCode, 403);
  assert.equal((await f.get({ "x-seats-ward": ids.otherRequest })).statusCode, 403);
  f.state.active = false; const hidden = await f.get(); assert.equal(hidden.statusCode, 403);
  assert.equal(hidden.body, JSON.stringify({ family: "forbidden" }));
});

test("request-body mutation during SDK preflight cannot substitute command data", async t => {
  const f = fixture(); t.after(() => f.app.close());
  f.app.addHook("preHandler", async request => {
    f.hook(sql => { if (sql.includes("session:current")) {
      const body = request.body as ReturnType<typeof f.body>; body.payload.action.stopPosition = 1; body.command_id = ids.otherRequest;
    } });
  });
  const result = await f.post(); assert.equal(result.statusCode, 201, result.body);
  assert.equal(f.events()[0]?.stop_position, 0); assert.equal(f.events()[0]?.command_id, ids.command);
});

test("cloned identity cannot enter the real canonical resolver private credential realm", async t => {
  const f = fixture(); t.after(() => f.app.close());
  const identity = await f.resolver.resolve(new Headers({ cookie: "seats=original" })); assert.ok(identity);
  // No authority SQL can run: clone is refused before its supplied transport.
  let queried = false;
  const transport: Tx = { async query() { queried = true; return []; } };
  await assert.rejects(f.resolver.current(transport, { ...identity }), SessionUnavailable); assert.equal(queried, false);
});

test("a copied request is a new credential admission, never a replacement for the cached original", async t => {
  const f = fixture(); t.after(() => f.app.close());
  let observed = false;
  f.app.addHook("preHandler", async request => {
    const original = await f.auth.session(request); assert.ok(original);
    const copy = { ...request, headers: { ...request.headers, cookie: "seats=untrusted-copy" } } as FastifyRequest;
    assert.equal(await f.auth.session(copy), null); assert.equal(await f.auth.session(request), original); observed = true;
  });
  assert.equal((await f.post()).statusCode, 201); assert.equal(observed, true);
});

test("retained command Tx cannot query while COMMIT is pending; raw/copy cannot mint late capability", async t => {
  const f = fixture(); t.after(() => f.app.close());
  let entered!: () => void, release!: () => void;
  const pending = new Promise<void>(r => { entered = r; }); const barrier = new Promise<void>(r => { release = r; });
  f.barrier(async () => { entered(); await barrier; });
  const request = f.post();
  try {
    await pending; const count = f.calls.length;
    await assert.rejects(f.tx().query("SELECT 'retained must never forward'"), /not active/);
    assert.throws(() => lateTransaction({ query: async () => ({ rows: [] }) }), /not active/);
    assert.equal(f.calls.length, count);
  } finally { release(); }
  assert.equal((await request).statusCode, 201);
  await assert.rejects(f.tx().query("SELECT 'finished must never forward'"), /not active/);
});

test("lost commit reply is unavailable, discards client, and requires explicit same-command retry", async t => {
  const f = fixture(); t.after(() => f.app.close()); f.state.lostCommit = true;
  const unknown = await f.post(); assert.equal(unknown.statusCode, 503); assert.equal(unknown.headers["cache-control"], "no-store");
  assert.deepEqual(unknown.json(), { family: "temporarily_unavailable" });
  assert.equal(f.state.commandBegins, 1); assert.equal(f.state.commandCommits, 1); assert.equal(f.state.discarded, 1);
  assert.equal(f.events().length, 1); assert.equal(f.events()[0]?.command_id, ids.command);
  f.state.lostCommit = false;
  const retry = await f.post(); assert.equal(retry.statusCode, 200, retry.body); assert.equal(retry.json().replay, true);
  assert.equal(f.events().length, 1); assert.equal(f.state.commandBegins, 2);
});

test("factory captures actual pool/AuthContext objects before caller replaces its ports bag", async t => {
  const f = fixture(); t.after(() => f.app.close());
  f.ports.pool = { connect: async () => { throw new Error("replacement pool must not run"); } } as unknown as Pool;
  // Replacing bag properties must not replace original captured authority.
  f.ports.auth = { ...f.auth, session: async () => { throw new Error("replacement auth must not run"); } };
  assert.equal((await f.post()).statusCode, 201);
});

test("direct action captures command input before awaiting the genuine SDK preflight", async t => {
  const f = fixture(); t.after(() => f.app.close());
  f.app.post("/direct-test", async request => {
    const input: ProgressWriteInput = { ...scope, expectedTenantVersion: 19, command: {
      commandId: ids.command, assignmentId: ids.assignment, direction: "outbound", expectedOccurrenceRevision: 4,
      expectedInputVersion: 7, expectedProgressVersion: 2, expectedPlanRevision: 1, action: { kind: "arrived", stopPosition: 0 },
    } };
    const pending = f.actions.record(request, input); input.command.action.stopPosition = 1;
    return pending;
  });
  const response = await f.app.inject({ method: "POST", url: "/direct-test", headers: f.headers });
  assert.equal(response.statusCode, 200, response.body); assert.equal(f.events()[0]?.stop_position, 0);
});

test("return-leg reports remain scoped explicit observations, with no release or attendance effect", async t => {
  const f = fixture("return"); t.after(() => f.app.close());
  const result = await f.post(); assert.equal(result.statusCode, 201, result.body); assert.equal(result.json().direction, "return");
  const read = await f.get(); assert.equal(read.statusCode, 200); assert.equal(read.json().people[0].latest, "unknown");
  assert.equal(read.json().qualifiedBounds, null); assert.equal(f.events()[0]?.kind, "arrived");
  assert.ok(!f.calls.some(c => /UPDATE\s+(request_leg|dispatch_assignment_leg)|INSERT INTO domain_outbox|attendance/i.test(c.sql)));
});

test("the last original-token DB-clock read catches expiry after all other rechecks", async t => {
  const f = fixture(); t.after(() => f.app.close()); let canonicalReads = 0;
  f.hook(sql => { if (sql.includes("session:current") && ++canonicalReads === 6) f.state.now = f.state.expires; });
  // SDK preflight, initial, ward, post-lock current, final ward, final current.
  const result = await f.post(); assert.equal(canonicalReads, 6); assert.equal(result.statusCode, 401, result.body);
  assert.equal(f.events().length, 0); assert.equal(f.tenant(), 19); assert.equal(f.state.commandCommits, 0);
  const last = f.calls.map(c => c.sql.includes("session:current")).lastIndexOf(true);
  assert.equal(f.calls[last + 1]?.sql, "SELECT clock_timestamp()::text AS at");
  assert.equal(f.calls[last + 2]?.sql, "ROLLBACK");
});

test("real purpose grant rejects copied grant and another command owner's Tx", async t => {
  const f = fixture(); t.after(() => f.app.close());
  const identity = await f.resolver.resolve(new Headers({ cookie: "seats=original" })); assert.ok(identity);
  const purpose = { ...scope, purpose: "offer-own" as const }; let originalGrant: Readonly<CurrentPurposeGrant> | undefined;
  await withConfirmedLateTransaction(pgLatePool(f.pool), async db => {
    const tx = lateTransaction(db); assert.equal(await f.resolver.current(tx, identity), identity);
    const granted = await authorizeCurrentPurpose(tx, identity, purpose); assert.ok(granted.ok); originalGrant = granted.grant;
    assert.equal(await recheckCurrentPurpose(tx, granted.grant, purpose), true);
    assert.equal(await recheckCurrentPurpose(tx, { ...granted.grant }, purpose), false);
    assert.throws(() => lateTransaction({ ...db }), /not active/);
  });
  await withConfirmedLateTransaction(pgLatePool(f.pool), async db => {
    assert.ok(originalGrant); assert.equal(await recheckCurrentPurpose(lateTransaction(db), originalGrant, purpose), false);
  });
});

test("retained command Tx is revoked before a pending ROLLBACK", async t => {
  const f = fixture(); t.after(() => f.app.close()); f.state.failTag = "progress:receipt-write";
  let entered!: () => void, release!: () => void;
  const pending = new Promise<void>(r => { entered = r; }); const barrier = new Promise<void>(r => { release = r; });
  f.hook(async sql => { if (sql === "ROLLBACK") { entered(); await barrier; } });
  const request = Promise.resolve(f.post());
  try { await pending; const count = f.calls.length;
    await assert.rejects(f.tx().query("SELECT 'must not follow rollback'"), /not active/); assert.equal(f.calls.length, count);
  } finally { release(); }
  assert.equal((await request).statusCode, 503); assert.equal(f.events().length, 0);
});

test("tenant advance during the occurrence lock wait is checked before any progress effect", async t => {
  const f = fixture(); t.after(() => f.app.close());
  f.hook(sql => { if (sql.includes("progress-action:scope-lock")) f.advanceTenant(); });
  const result = await f.post(); assert.equal(result.statusCode, 409, result.body);
  assert.equal(f.tenant(), 20); assert.equal(f.events().length, 0); assert.equal(f.progress(), 2);
  assert.ok(!f.calls.some(c => c.sql.includes("progress:advance")));
});


// Browser source -> actual route -> genuine private session/current-purpose and
// progress modules. Only SDK HTTP and PostgreSQL transport/storage are scripted.
function browserSource(f: ReturnType<typeof fixture>) {
  let command = 0;
  return createDriverProgressSource({ currentWard: () => ids.tenant, currentSessionGeneration: () => "one",
    lifecycleSignal: new AbortController().signal, csrf: async () => f.headers["x-seats-csrf"],
    newCommandId: () => `20000000-0000-4000-8000-${String(++command).padStart(12, "0")}`,
    fetcher: async (url, init) => {
      const response = await f.app.inject({ method: init?.method === "POST" ? "POST" : "GET", url: String(url),
        headers: { ...f.headers, ...Object.fromEntries(new Headers(init?.headers).entries()) },
        ...(init?.body ? { payload: String(init.body) } : {}) });
      return new Response(response.body, { status: response.statusCode, headers: { "content-type": "application/json" } });
    } });
}
for (const direction of ["outbound", "return"] as const) test(`browser source drives genuine ${direction} progress with current server context`, async t => {
  const f = fixture(direction); t.after(() => f.app.close()); const source = browserSource(f);
  const selected = { occurrenceId: ids.occurrence, assignmentId: ids.assignment, direction };
  const load = async () => { const result = await source.load(selected); assert.equal(result.kind, "ready");
    if (result.kind !== "ready") throw Error("Current authorized read unavailable"); return result.view; };
  let view = await load(); assert.equal(view.context.tenantVersion, 19); assert.deepEqual(view.context.stopPositions, [0, 1]);
  const actions: ProgressAction[] = [{ kind: "arrived", stopPosition: 0 }, { kind: "not_here", stopPosition: 0, personId: ids.otherRequest },
    { kind: "boarded", stopPosition: 0, personId: ids.otherRequest }, { kind: "departed", stopPosition: 0 },
    { kind: "arrived", stopPosition: 1 }, { kind: "alighted", stopPosition: 1, personId: ids.otherRequest }];
  for (const [index, action] of actions.entries()) {
    assert.equal((await source.record(view, action)).kind, "recorded"); view = await load();
    assert.equal(view.context.tenantVersion, 20 + index); assert.equal(view.progressVersion, 3 + index);
    if (action.kind === "not_here") assert.equal(view.people[0]?.latest, "unknown", "not-here is never not-boarded");
  }
  assert.equal(view.people[0]?.latest, "alighted"); assert.equal(f.events().length, 6);
  assert.ok(!f.calls.some(c => /UPDATE\s+(request_leg|dispatch_assignment_leg)|INSERT INTO domain_outbox|attendance/i.test(c.sql)));
});
test("browser source retries genuine lost COMMIT using original command and stale tenant version once", async t => {
  const f = fixture(); t.after(() => f.app.close()); const source = browserSource(f);
  const selected = { occurrenceId: ids.occurrence, assignmentId: ids.assignment, direction: "outbound" as const };
  const read = await source.load(selected); assert.equal(read.kind, "ready"); if (read.kind !== "ready") return;
  f.state.lostCommit = true;
  assert.equal((await source.record(read.view, { kind: "arrived", stopPosition: 0 })).kind, "uncertain");
  assert.equal(f.events().length, 1); f.state.lostCommit = false;
  assert.deepEqual(await source.retry(), { kind: "recorded", replay: true }); assert.equal(f.events().length, 1);
});
test("read bridge cannot release private context after original-session revocation or storage failure", async t => {
  for (const failure of ["revocation", "storage"] as const) {
    const f = fixture(); t.after(() => f.app.close());
    if (failure === "storage") f.state.failTag = "progress-action:read-stops";
    else f.hook(sql => { if (sql.includes("progress-action:read-stops")) f.base.state.sourceCurrent = false; });
    const read = await f.get(); assert.ok([401, 403, 503].includes(read.statusCode), read.body);
    assert.ok(!read.body.includes("stopPositions") && !read.body.includes("tenantVersion") && !read.body.includes(ids.otherRequest));
    assert.equal(f.events().length, 0);
  }
});

test("browser source never turns not-here into not-boarded until the driver explicitly reports it", async t => {
  const f = fixture(); t.after(() => f.app.close()); const source = browserSource(f);
  const selected = { occurrenceId: ids.occurrence, assignmentId: ids.assignment, direction: "outbound" as const };
  for (const action of [{ kind: "arrived", stopPosition: 0 }, { kind: "not_here", stopPosition: 0, personId: ids.otherRequest },
    { kind: "not_boarded", stopPosition: 0, personId: ids.otherRequest }] as ProgressAction[]) {
    const read = await source.load(selected); assert.equal(read.kind, "ready"); if (read.kind !== "ready") return;
    assert.equal(read.view.people[0]?.latest, "unknown"); assert.equal((await source.record(read.view, action)).kind, "recorded");
  }
  const final = await source.load(selected); assert.equal(final.kind, "ready");
  if (final.kind === "ready") assert.equal(final.view.people[0]?.latest, "not_boarded");
  assert.equal(f.events().length, 3); assert.ok(!f.calls.some(c => /UPDATE\s+(request_leg|dispatch_assignment_leg)/i.test(c.sql)));
});

// Genuine API -> browser decoder -> actual React rendering regression for UI-N1.
// SQL storage and SDK transport are scripted; this is not a browser/PG claim.
test("current not-here observation survives refresh and renders separately from boarding", async t => {
  const { renderProgressFixture } = await import("../../../web/src/features/driver/progress-render.fixture.tsx");
  const f = fixture(); t.after(() => f.app.close()); const source = browserSource(f);
  const selected = { occurrenceId: ids.occurrence, assignmentId: ids.assignment, direction: "outbound" as const };
  const load = async () => { const r = await source.load(selected); assert.equal(r.kind, "ready"); if (r.kind !== "ready") throw Error("read failed"); return r.view; };
  for (const action of [{ kind: "arrived", stopPosition: 0 }, { kind: "not_here", stopPosition: 0, personId: ids.otherRequest }] as ProgressAction[])
    assert.equal((await source.record(await load(), action)).kind, "recorded");
  let view = await load(); assert.equal(view.people[0]?.latest, "unknown"); assert.equal(view.notHere.length, 1);
  const render = () => renderProgressFixture(selected, view);
  assert.match(render(), /Not here, as reported at stop 1/); assert.match(render(), /Boarding not reported/);
  assert.equal((await source.record(view, { kind: "boarded", stopPosition: 0, personId: ids.otherRequest })).kind, "recorded");
  view = await load(); assert.equal(view.people[0]?.latest, "boarded"); assert.equal(view.notHere.length, 1);
  assert.match(render(), /Boarded, as reported/); assert.match(render(), /separate observation does not change boarding status/);
  assert.ok(!f.calls.some(c => /UPDATE\s+(request_leg|dispatch_assignment_leg)|attendance|INSERT INTO domain_outbox/i.test(c.sql)));
});
