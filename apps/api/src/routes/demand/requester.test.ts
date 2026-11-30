/** HTTP protocol checks use scripted SQL/session boundaries, not PostgreSQL proof. */
import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify from "fastify";
import type { Pool } from "pg";
import { canonicalDigest } from "@seats/shared";
import type { AuthContext } from "../../platform/session.ts";
import { registerRequesterRoutes } from "./requester.ts";
const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ward = id(1), person = id(2), requestId = id(3);
const payload = { occurrence_id: id(4), rider_ids: [person], outbound: "required", return: "declined", pickup: { source: "entered", address_line: "Fictional home" } };
const command = { command_id: id(5), tenant_context: ward, expected_version: 0, payload };
async function harness() {
  const state = { current: true, session: true, csrf: true, member: true, commitFails: false, context: false, reads: [] as string[], connect: 0, wards: 0 };
  const pool = { async connect() { state.connect++; return { async query(sql: string) {
    state.reads.push(sql);
    if (sql === "COMMIT" && state.commitFails) throw Error("commit response lost");
    if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return { rows: [] };
    assert.ok(state.wards > 0, "canonical ward/current session before any protected query");
    if (sql.includes("seats_set_context")) { state.context = true; return { rows: [] }; }
    assert.ok(state.context);
    if (sql.includes("SELECT timezone FROM tenant")) return { rows: [{ timezone: "America/New_York" }] };
    if (sql.includes("pg_advisory_xact_lock")) return { rows: [] };
    if (sql.includes("FROM command_receipt")) return { rows: [{ payload_digest: canonicalDigest({ kind: "submit_request", payload }), committed_version: 1,
      result: { kind: "submit_request", family: "committed", requestId } }] };
    if (sql.includes("FROM ride_request")) return { rows: [] };
    throw Error(`Unexpected scripted SQL: ${sql}`);
  }, release() {} }; } } as unknown as Pool;
  const auth: AuthContext = {
    session: async () => state.session ? { userId: "user", sessionId: "cookie" } : null,
    currentSession: async () => state.current ? { userId: "user", sessionId: "cookie" } : null,
    csrfToken: () => "csrf", csrfAllows: () => state.csrf,
    async requireSession(req, reply) {
      if (!state.session || !state.csrf || (req.method === "POST" && req.headers.origin !== "https://seats.test"))
        reply.code(state.session ? 403 : 401).send({ family: "forbidden" });
    },
    async ward(tx, req, requestedWard) {
      state.wards++;
      const current = await auth.currentSession(tx, req);
      const named = requestedWard ?? req.headers["x-seats-ward"];
      if (!current || named !== ward || (req.headers["x-seats-ward"] !== undefined && req.headers["x-seats-ward"] !== named))
        return { ok: false, status: 403, body: { family: "forbidden" } };
      return { ok: true, actor: { tenantId: ward, actorId: person, capabilities: state.member ? ["member"] : [] } };
    },
    refuse: (reply, refusal) => reply.code(refusal.status).send(refusal.body),
  };
  const app = Fastify(); registerRequesterRoutes(app, { pool, auth, clock: { now: () => new Date("2026-10-10T15:00:00Z") } });
  // Same neutral shared error policy as Foundation; internal SQL must never serialize.
  app.setErrorHandler((_error, _req, reply) => reply.code(503).send({ family: "temporarily_unavailable" }));
  const submit = (body: unknown = command) => app.inject({ method: "POST", url: "/v1/demand/requests",
    headers: { origin: "https://seats.test", "content-type": "application/json", "x-seats-ward": ward, "x-seats-csrf": "csrf" }, payload: JSON.stringify(body) });
  return { app, state, submit };
}
test("real requester route replays stored command through canonical current ward transaction", async () => {
  const h = await harness(); try {
    const reply = await h.submit(); assert.equal(reply.statusCode, 200);
    assert.deepEqual(reply.json(), { family: "already_applied", commandId: id(5), requestId, committedVersion: 1 });
    assert.equal(reply.headers["cache-control"], "no-store"); assert.equal(h.state.wards, 1);
    assert.equal(h.state.reads.at(-1), "COMMIT");
    assert.equal(h.state.reads.some(q => /INSERT INTO|UPDATE /.test(q)), false, "replay creates no request/outbox twice");
  } finally { await h.app.close(); }
});
test("revoked canonical session and denied membership do no protected SQL or receipt disclosure", async () => {
  for (const field of ["current", "member"] as const) {
    const h = await harness(); try {
      h.state[field] = false; const reply = await h.submit();
      assert.equal(reply.statusCode, 403); assert.deepEqual(reply.json(), { family: "forbidden" });
      assert.equal(h.state.context, false); assert.deepEqual(h.state.reads, ["BEGIN", "COMMIT"]);
    } finally { await h.app.close(); }
  }
});
test("CSRF/signed-out denial precedes DB and is no-store", async () => {
  for (const field of ["csrf", "session"] as const) {
    const h = await harness(); try { h.state[field] = false;
      const reply = await h.submit(); assert.equal(reply.statusCode, field === "csrf" ? 403 : 401);
      assert.equal(h.state.connect, 0); assert.equal(reply.headers["cache-control"], "no-store");
    } finally { await h.app.close(); }
  }
});
test("foreign tenant envelope and malformed leg choice cannot read/create request", async () => {
  const h = await harness(); try {
    assert.equal((await h.submit({ ...command, payload: { ...payload, outbound: "declined" } })).statusCode, 422);
    assert.equal(h.state.connect, 0);
    const foreign = await h.submit({ ...command, tenant_context: id(8) });
    assert.equal(foreign.statusCode, 403); assert.deepEqual(foreign.json(), { family: "forbidden" });
    assert.equal(h.state.context, false);
  } finally { await h.app.close(); }
});
test("missing own request is neutral; stale current session cannot reach stored request query", async () => {
  const h = await harness(); try {
    const get = () => h.app.inject({ method: "GET", url: `/v1/demand/requests/${requestId}`, headers: { "x-seats-ward": ward } });
    const missing = await get(); assert.equal(missing.statusCode, 404); assert.deepEqual(missing.json(), { family: "forbidden" });
    const before = h.state.reads.filter(q => q.includes("FROM ride_request")).length;
    h.state.current = false;
    assert.equal((await get()).statusCode, 404);
    assert.equal(h.state.reads.filter(q => q.includes("FROM ride_request")).length, before);
  } finally { await h.app.close(); }
});
test("uncertain COMMIT cannot return a saved request or leak internal error", async () => {
  const h = await harness(); try {
    h.state.commitFails = true; const reply = await h.submit(); assert.equal(reply.statusCode, 503);
    assert.deepEqual(reply.json(), { family: "temporarily_unavailable" });
    assert.doesNotMatch(reply.body, /requestId|commit response lost|Fictional/);
  } finally { await h.app.close(); }
});

test("own-request lookup uses canonical current membership; only an actual empty query is ready", async () => {
  const h = await harness(); try {
    const get = (question = ward) => h.app.inject({ method: "GET", url: `/v1/demand/own-requests?occurrenceId=${id(4)}`, headers: { "x-seats-ward": question } });
    const empty = await get(); assert.equal(empty.statusCode, 200); assert.deepEqual(empty.json(), { value: { requestIds: [], openRequestIds: [] } });
    assert.equal(empty.headers["cache-control"], "no-store"); assert.equal(h.state.wards, 2, "current membership rechecked after read");
    const before = h.state.reads.filter(q => q.includes("FROM ride_request")).length;
    assert.equal((await get(id(9))).statusCode, 404);
    h.state.member = false; assert.equal((await get()).statusCode, 404);
    assert.equal(h.state.reads.filter(q => q.includes("FROM ride_request")).length, before);
    h.state.session = false; assert.equal((await get()).statusCode, 401);
  } finally { await h.app.close(); }
});
