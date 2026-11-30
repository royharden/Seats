/** Scripted SQL/AuthContext + Fastify.inject. These checks do not execute PostgreSQL or RLS. */
import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { registerDriverPlanRoutes, type DriverPlanRouteDeps } from "./driver-plan.ts";
import { memberSessionRows } from "../../../../../packages/domain/auth/test/member-session-fake.ts";

const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const tenant = id(1), actor = id(2), session = id(3), user = id(4), occurrence = id(5), plan = id(6);
async function setup() {
  const state = { signedIn: true, live: true, changedIdentity: false, foreignPerson: false, noPlan: false, empty: false,
    failStorage: false, revokeAfterRead: false, advanceAfterRead: false, releaseAfterMetadata: false,
    missingHeader: false, missingResult: false, missingTuple: false, corruptTuple: false, corruptPublication: false, advanceInput: false,
    queries: [] as { sql: string; params?: unknown[] }[], metadataReads: 0 };
  const deps: DriverPlanRouteDeps = {
    clock: { now: () => new Date("2026-10-17T22:00:00Z") },
    auth: {
      session: async () => state.signedIn ? { userId: user, sessionId: session } : null,
      currentSession: async () => state.live ? { userId: user, sessionId: state.changedIdentity ? id(99) : session } : null,
      csrfAllows: () => false, csrfToken: () => "unused", requireSession: async () => {},
      refuse: (reply, refusal) => reply.code(refusal.status).send(refusal.body),
      ward: async (_tx, request, asked) => state.live && asked === tenant && request.headers["x-seats-ward"] === tenant
        ? { ok: true, actor: { tenantId: tenant, actorId: actor, capabilities: ["member"] } }
        : { ok: false, status: 403, body: { family: "forbidden" } },
    },
    pool: { connect: async () => ({ release() {}, async query(sql: string, params?: unknown[]) {
      state.queries.push({ sql, params }); let rows: unknown[] = [];
      if (sql.includes("seats_lock_current_authority")) { if (state.failStorage) throw Error("synthetic missing storage"); rows = [{ locked: state.live }]; }
      else if (memberSessionRows(sql, params, { principalId: actor, now: "2026-10-17T22:00:00Z", sessionExpiresAt: "2026-10-20T00:00:00Z", live: state.live })) {
        rows = memberSessionRows(sql, params, { principalId: actor, now: "2026-10-17T22:00:00Z", sessionExpiresAt: "2026-10-20T00:00:00Z", live: state.live })!;
      }
      else if (sql.includes("FROM identity_session")) {
        rows = state.live ? [{ id: session, user_id: user, expires_at: "2026-10-20T00:00:00Z" }] : [];
        if (state.releaseAfterMetadata && state.metadataReads > 0) { state.live = false; rows = []; }
      }
      else if (sql.includes("seats_authorize")) rows = [{ person_id: actor, tenant_id: tenant, capabilities: ["member"] }];
      else if (sql.includes("FROM membership m")) rows = [{ capabilities: ["member"], version: 7, membership_revision: "4" }];
      else if (sql.includes("SELECT occurrence_id")) rows = [{ occurrence_id: occurrence }];
      else if (sql.includes("AS tenant_id") && sql.includes("AS actor_id")) rows = [{ tenant_id: tenant, actor_id: actor }];
      else if (sql.includes("SELECT o.publication_revision")) {
        state.metadataReads++;
        rows = state.missingTuple ? [] : [{ publication_revision: state.corruptPublication ? -1 : state.noPlan ? 0 : 2, input_version: state.corruptTuple ? -1 : 9,
          plan_id: state.noPlan || state.missingHeader ? null : plan,
          result: state.noPlan || state.missingHeader || state.missingResult ? null : { unmet: [{ legId: "other-request:return", reason: "private-cause", owner: "leaders" }] } }];
        if (state.revokeAfterRead) state.live = false;
      }
      else if (sql.includes("FROM dispatch_assignment_leg a")) {
        assert.equal(params?.[3], "driver", "bug: HTTP path must not request leader audience");
        assert.deepEqual(params?.[4], [actor], "bug: person scope must come from canonical session");
        assert.match(sql, /r\.driver_person_id=ANY\(\$5::uuid\[\]\)/, "bug: SQL must restrict actual driver");
        rows = state.empty ? [] : ["outbound", "return"].map((direction, index) => ({ request_id: id(10 + index), direction,
          driver_person_id: state.foreignPerson ? id(88) : actor, route_id: id(20 + index), assignment_id: id(30 + index),
          ack_status: index ? "acknowledged" : "not_acknowledged" }));
      }
      else if (sql.includes("SELECT publication_revision,input_version")) rows = [{ publication_revision: state.advanceAfterRead ? 3 : 2, input_version: state.advanceInput ? 10 : 9 }];
      else if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK" || sql.startsWith("SET TRANSACTION") || sql.includes("seats_set_context")) {}
      else throw Error(`Unexpected scripted SQL: ${sql}`);
      return { rows };
    } }) } as unknown as DriverPlanRouteDeps["pool"],
  };
  const app = Fastify(); registerDriverPlanRoutes(app, deps); await app.ready();
  const read = (suffix = "", ward = tenant) => app.inject({ method: "GET", url: `/v1/dispatch/occurrences/${occurrence}/driver-plan${suffix}`, headers: { "x-seats-ward": ward } });
  return { app, state, read };
}

test("own driver metadata uses actual member authority and driver SQL filter; never exports other subjects or causes", async () => {
  const f = await setup(); try {
    const response = await f.read(); assert.equal(response.statusCode, 200); assert.equal(response.headers["cache-control"], "no-store");
    assert.deepEqual(response.json(), { occurrenceId: occurrence, plan: { kind: "published", planId: plan, planRevision: "2", inputVersion: "9", legs: [
      { assignmentId: id(30), direction: "outbound", planRevision: "2", ackStatus: "not_acknowledged" },
      { assignmentId: id(31), direction: "return", planRevision: "2", ackStatus: "acknowledged" },
    ] } });
    assert.doesNotMatch(response.body, /requestId|driverPersonId|routeId|unmet|private-cause|phone|address/);
    assert.ok(f.state.queries[1]?.sql.startsWith("SET TRANSACTION"));
    assert.equal(f.state.queries.some(q => /^(INSERT|UPDATE|DELETE)/.test(q.sql)), false);
  } finally { await f.app.close(); }
});

test("no published plan and a published plan with no own assignments remain distinct", async () => {
  const f = await setup(); try {
    f.state.noPlan = true; assert.deepEqual((await f.read()).json(), { occurrenceId: occurrence, plan: { kind: "no_plan", planRevision: "0", inputVersion: "9" } });
    f.state.noPlan = false; f.state.empty = true;
    assert.deepEqual((await f.read()).json().plan.legs, []);
  } finally { await f.app.close(); }
});

test("foreign ward, original-session switch and authority loss after read disclose no publication", async () => {
  for (const scenario of ["foreign", "identity", "revoked", "expired"] as const) {
    const f = await setup(); try {
      f.state.changedIdentity = scenario === "identity"; f.state.revokeAfterRead = scenario === "revoked";
      f.state.releaseAfterMetadata = scenario === "expired";
      const response = await f.read("", scenario === "foreign" ? id(88) : tenant);
      assert.equal(response.statusCode, 403, scenario); assert.equal(response.headers["cache-control"], "no-store");
      assert.doesNotMatch(response.body, /planRevision|assignmentId|10000000/);
    } finally { await f.app.close(); }
  }
});

test("missing/corrupt stored plan and a revision race are unavailable, never fake empty success or membership loss", async () => {
  // what_bug_this_catches: null from the genuine publication reader previously
  // became403, causing the shared browser fetcher to erase a still-valid session.
  for (const scenario of ["header", "result", "tuple", "input", "publication", "plan-revision", "input-revision"] as const) {
    const f = await setup(); try {
      f.state.missingHeader = scenario === "header"; f.state.missingTuple = scenario === "tuple";
      f.state.missingResult = scenario === "result"; f.state.corruptTuple = scenario === "input";
      f.state.corruptPublication = scenario === "publication"; f.state.advanceAfterRead = scenario === "plan-revision";
      f.state.advanceInput = scenario === "input-revision";
      const response = await f.read(); assert.equal(response.statusCode, 503, scenario);
      assert.equal(response.headers["cache-control"], "no-store"); assert.deepEqual(response.json(), { family: "temporarily_unavailable" });
      assert.equal(f.state.live, true); assert.doesNotMatch(response.body, /no_plan|legs|planRevision|assignmentId/);
    } finally { await f.app.close(); }
  }
});

test("unreadable publication never short-circuits the final original-session liveness check", async () => {
  // what_bug_this_catches: correcting null->503 must not skip genuine session loss
  // when metadata caused the publication reader to return before its final audience check.
  const f = await setup(); try {
    f.state.missingResult = true; f.state.releaseAfterMetadata = true;
    const response = await f.read(); assert.equal(response.statusCode, 403);
    assert.equal(response.headers["cache-control"], "no-store"); assert.deepEqual(response.json(), { family: "forbidden" });
  } finally { await f.app.close(); }
});

test("missing session, storage failure and unexpected foreign driver rows fail closed", async () => {
  for (const scenario of ["missing-session", "storage", "foreign-row"] as const) {
    const f = await setup(); try {
      f.state.signedIn = scenario !== "missing-session"; f.state.failStorage = scenario === "storage"; f.state.foreignPerson = scenario === "foreign-row";
      const response = await f.read(); assert.equal(response.statusCode, scenario === "missing-session" ? 401 : 503);
      assert.equal(response.headers["cache-control"], "no-store"); assert.doesNotMatch(response.body, /planRevision|assignmentId/);
      if (scenario === "missing-session") assert.equal(f.state.queries.length, 0);
    } finally { await f.app.close(); }
  }
});

test("client audience/person selectors and malformed params are refused before protected reads", async () => {
  const f = await setup(); try {
    for (const suffix of [`?driverId=${id(88)}`, "?audience=leader", "?personIds=all"]) {
      const response = await f.read(suffix); assert.equal(response.statusCode, 422); assert.equal(response.headers["cache-control"], "no-store");
    }
    const malformed = await f.app.inject({ method: "GET", url: "/v1/dispatch/occurrences/not-an-id/driver-plan", headers: { "x-seats-ward": tenant } });
    assert.equal(malformed.statusCode, 422); assert.equal(malformed.headers["cache-control"], "no-store"); assert.equal(f.state.queries.length, 0);
  } finally { await f.app.close(); }
});
