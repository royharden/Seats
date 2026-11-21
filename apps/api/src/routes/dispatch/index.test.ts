/** Fastify.inject + scripted SQL/AuthContext. No PostgreSQL/LOGIN/browser proof. */
import assert from "node:assert/strict";
import test from "node:test";
import { MEMBER_SESSION_FACTOR_SQL, MEMBER_SESSION_START_SQL } from "../../../../../packages/domain/auth/src/member-session-factor.ts";
import Fastify from "fastify";
import { registerDispatchRoutes, type DispatchRouteDeps, type PublicationRequestContext } from "./index.ts";

const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const tenant = id(1), actor = id(2), session = id(3), user = id(4), occurrence = id(5);
const now = "2026-10-17T22:00:00Z", expires = "2026-10-20T00:00:00Z";
async function setup(useRequestFactory = false) {
  const state = { live: true, leader: true, csrf: true, signedIn: true, reads: 0, writes: 0, revokedAfterRead: false, queries: [] as string[], lockFailure: false };
  const capabilities = () => state.leader ? ["member", "super-leader"] : ["member"];
  const deps: DispatchRouteDeps = {
    clock: { now: () => new Date(now) },
    auth: {
      session: async () => state.signedIn ? { userId: user, sessionId: session } : null,
      currentSession: async () => state.live && state.signedIn ? { userId: user, sessionId: session } : null,
      csrfAllows: () => state.csrf, csrfToken: () => "synthetic", requireSession: async () => {}, refuse: (reply, refusal) => reply.code(refusal.status).send(refusal.body),
      ward: async (_tx, request, envelopeWard) => state.live && state.signedIn && (envelopeWard === tenant) && (!request.headers["x-seats-ward"] || request.headers["x-seats-ward"] === tenant)
        ? { ok: true, actor: { tenantId: tenant, actorId: actor, capabilities: capabilities() } } : { ok: false, status: 403, body: { family: "forbidden" } },
    },
    pool: { connect: async () => ({ release() {}, async query(sql: string, params: readonly unknown[] = []) {
      state.queries.push(sql); let rows: unknown[] = [];
      if (sql.includes("seats_lock_current_authority")) { if (state.lockFailure) throw Error("synthetic SQL unavailable"); rows = [{ locked: state.live }]; }
      else if (sql === MEMBER_SESSION_START_SQL) rows = [{ observed_at: now }];
      else if (sql === MEMBER_SESSION_FACTOR_SQL) {
        rows = state.live && state.signedIn && params.length === 3
          && params[0] === session && params[1] === user && params[2] === tenant ? [{
            session_id: session, user_id: user, tenant_id: tenant, principal_id: actor,
            session_kind: "individual", companionship_id: null, factor_generation: null, verification_id: null,
            acting_occupant_id: null, credential_version: null, authority_revision: "a".repeat(64),
            source_ref: "assisted24:member-session:individual:" + actor,
            observed_at: now, checked_at: now, valid_until: expires,
            actor_role: "seats_app", login_role: "seats_app", isolation: "read committed",
          }] : [];
      }
      else if (sql.includes("FROM identity_session")) rows = state.live && state.signedIn
        && params[0] === session && params[1] === user ? [{ id: session, user_id: user, expires_at: expires }] : [];
      else if (sql.includes("seats_authorize")) rows = [{ person_id: actor, tenant_id: tenant, capabilities: capabilities() }];
      else if (sql.includes("FROM membership m")) rows = [{ capabilities: capabilities(), version: 7, membership_revision: "4" }];
      else if (sql.includes("SELECT occurrence_id")) rows = [{ occurrence_id: occurrence }];
      else if (sql.includes("AS tenant_id") && sql.includes("AS actor_id")) rows = [{ tenant_id: tenant, actor_id: actor }];
      else if (sql.includes("SELECT o.publication_revision")) {
        state.reads++; rows = [{ publication_revision: 0, input_version: 9, plan_id: null, result: null }];
        if (state.revokedAfterRead) state.live = false;
      } else if (sql.includes("SELECT o.input_version")) rows = [];
      else if (sql.startsWith("INSERT") || sql.startsWith("UPDATE")) { state.writes++; throw Error("unexpected write"); }
      else if (sql.startsWith("BEGIN") || sql.startsWith("SET TRANSACTION") || sql === "COMMIT" || sql === "ROLLBACK" || sql.includes("seats_set_context")) {}
      else throw Error(`Unexpected scripted SQL: ${sql}`);
      return { rows };
    } }) } as unknown as DispatchRouteDeps["pool"],
    publication: { candidateFingerprint: "synthetic-protocol-only", controls: async () => null,
      readers: { demand: { confirmedLegsForMatching: async () => ({ ok: false, reason: "not-built" }) }, supply: { yesOffersForMatching: async () => ({ ok: false, reason: "not-built" }) } },
      context: async () => { throw Error("not-built"); }, assignmentTiming: async () => { throw Error("assignment timing unavailable: must not be called by route protocol fixture"); }, recipientEffects: async () => null, supersedeAssignmentNotices: async () => { throw Error("not-built"); } },
  };
  const calls: Readonly<PublicationRequestContext>[] = [];
  const routeDeps: DispatchRouteDeps = useRequestFactory ? {
    pool: deps.pool, clock: deps.clock, auth: deps.auth,
    publicationForRequest: async context => { calls.push(context); return deps.publication!; },
  } : deps;
  const app = Fastify(); registerDispatchRoutes(app, routeDeps); await app.ready();
  const prepare = (payload: unknown = { mode: "weekly_automatic" }) => app.inject({ method: "POST", url: `/v1/dispatch/occurrences/${occurrence}/prepare`,
    headers: { "x-seats-ward": tenant }, payload: { command_id: id(10), expected_version: 7, tenant_context: tenant, payload } });
  const read = () => app.inject({ method: "GET", url: `/v1/dispatch/occurrences/${occurrence}`, headers: { "x-seats-ward": tenant } });
  return { app, state, prepare, read, deps, calls };
}
test("leader read uses real purpose logic over scripted rows, returns no-plan distinctly, no-store", async () => {
  const f = await setup(); try {
    const response = await f.read(); assert.equal(response.statusCode, 200); assert.equal(response.headers["cache-control"], "no-store");
    assert.deepEqual(response.json(), { publication: { kind: "no_plan", inputVersion: "9", planRevision: "0" }, tenantVersion: "7" });
    const start = f.state.queries.indexOf(MEMBER_SESSION_START_SQL);
    assert.ok(start >= 0 && start < f.state.queries.indexOf(MEMBER_SESSION_FACTOR_SQL));
    assert.equal(f.state.writes, 0); assert.ok(f.state.queries.indexOf("SET TRANSACTION ISOLATION LEVEL READ COMMITTED") < f.state.queries.findIndex(q => q.includes("seats_lock_current_authority")));
  } finally { await f.app.close(); }
});

test("request factory runs only after original session, CSRF and current purpose admission", async () => {
  // what_bug_this_catches: source factories run before authentication or reuse
  // a global request-independent source closure. Scripted route protocol only.
  const f = await setup(true); try {
    f.state.signedIn = false; assert.equal((await f.prepare()).statusCode, 401);
    f.state.signedIn = true; f.state.csrf = false; assert.equal((await f.prepare()).statusCode, 403);
    f.state.csrf = true; f.state.leader = false; assert.equal((await f.prepare()).statusCode, 403);
    assert.equal(f.calls.length, 0);
    f.state.leader = true;
    assert.equal((await f.prepare()).statusCode, 503, "incomplete protocol fixture is not a completed publication");
    assert.equal(f.calls.length, 1);
    const context = f.calls[0]!;
    assert.ok(Object.isFrozen(context)); assert.ok(Object.isFrozen(context.key));
    assert.equal(context.request.url, `/v1/dispatch/occurrences/${occurrence}/prepare`);
    assert.deepEqual(context.key, { tenantId: tenant, occurrenceId: occurrence });
    assert.equal(context.actorId, actor); assert.equal(context.mode, "weekly_automatic"); assert.equal(context.action, "prepare");
    assert.equal(f.state.writes, 0);
  } finally { await f.app.close(); }
});

test("request-factory alternative keeps assignment timing mandatory at runtime", async () => {
  const f = await setup(true); try {
    delete (f.deps.publication as Partial<NonNullable<DispatchRouteDeps["publication"]>>).assignmentTiming;
    assert.equal((await f.prepare()).statusCode, 503);
    assert.equal(f.calls.length, 1); assert.equal(f.state.writes, 0);
    assert.ok(!f.state.queries.some(sql => sql.includes("SELECT o.input_version")), "repository did not start with missing timing");
  } finally { await f.app.close(); }
});
test("member, stale authority, another ward and mutex failure disclose no plan", async () => {
  for (const scenario of ["member", "revoked", "foreign", "lock-failed"] as const) {
    const f = await setup(); try {
      if (scenario === "member") f.state.leader = false;
      if (scenario === "revoked") f.state.revokedAfterRead = true;
      if (scenario === "lock-failed") f.state.lockFailure = true;
      const response = scenario === "foreign" ? await f.app.inject({ method: "GET", url: `/v1/dispatch/occurrences/${occurrence}`, headers: { "x-seats-ward": id(88) } }) : await f.read();
      assert.equal(response.statusCode, scenario === "lock-failed" ? 503 : 403); assert.doesNotMatch(response.body, /planRevision|inputVersion|10000000/);
      assert.equal(f.state.writes, 0);
    } finally { await f.app.close(); }
  }
});
test("client actor/roster injection and malformed revision are rejected before authority/storage", async () => {
  const f = await setup(); try {
    for (const payload of [{ mode: "weekly_automatic", actorId: actor }, { mode: "weekly_automatic", roster: [actor] }, { mode: "bypass" }]) assert.equal((await f.prepare(payload)).statusCode, 422);
    assert.equal(f.state.queries.length, 0);
    const response = await f.app.inject({ method: "POST", url: `/v1/dispatch/occurrences/${occurrence}/publish`, payload: {
      command_id: id(10), expected_version: 7, tenant_context: tenant, payload: { mode: "weekly_automatic", proposalId: id(11), expected: { tenant: "8" } } } });
    assert.equal(response.statusCode, 422); assert.equal(f.state.queries.length, 0);
  } finally { await f.app.close(); }
});
test("missing session and failed CSRF stop before publication ports; missing real ports fail closed", async () => {
  const f = await setup(); try {
    f.state.signedIn = false; assert.equal((await f.prepare()).statusCode, 401);
    f.state.signedIn = true; f.state.csrf = false; assert.equal((await f.prepare()).statusCode, 403); assert.equal(f.state.queries.length, 0);
    f.state.csrf = true; assert.equal((await f.prepare()).statusCode, 503); assert.equal(f.state.writes, 0);
  } finally { await f.app.close(); }
});
