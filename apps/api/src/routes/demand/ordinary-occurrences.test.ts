/** Actual route/current-purpose functions over scripted SQL; no PostgreSQL or SDK proof. */
import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify from "fastify";
import type { Pool } from "pg";
import type { AuthContext } from "../../platform/session.ts";
import { registerOrdinaryOccurrenceRoutes } from "./ordinary-occurrences.ts";
const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ward = id(1), person = id(2), identity = { userId: id(3), sessionId: id(4) };
async function harness() {
  const state = { signedIn: true, current: true, version: 7, invalidateDuringRead: false, unavailable: false,
    allowed: [id(5)] as string[], connects: 0, wards: 0, queries: [] as string[] };
  const row = { occurrenceId: id(5), label: "Stored ordinary Sunday", kind: "sunday", localDate: "2026-10-11", startLocal: "11:00",
    timezone: "America/New_York", destination: "Stored synthetic venue", status: "scheduled", revision: 2, inputVersion: "3" };
  const pool = { async connect() { state.connects++; return { async query(sql: string, args: unknown[] = []) {
    state.queries.push(sql); if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return { rows: [] };
    assert.ok(state.wards > 0, "canonical ward first before protected SQL");
    if (sql.includes("seats_set_context") || sql.includes("set_config")) return { rows: [] };
    if (sql.includes("seats_lock_current_authority")) return { rows: [{ locked: true }] };
    if (sql.includes("FROM identity_session")) return { rows: [{ id: identity.sessionId, user_id: identity.userId, expires_at: "2099-01-01T00:00:00Z" }] };
    if (sql.includes("seats_authorize")) return { rows: [{ person_id: person, tenant_id: ward, capabilities: ["member"] }] };
    if (sql.includes("SELECT m.capabilities, s.version")) return { rows: [{ capabilities: ["member"], version: state.version, membership_revision: "current" }] };
    if (sql.includes("calendar:ordinary-picker")) {
      assert.deepEqual(args, [ward, person, "2026-10-01", "2026-10-31", [id(5)]]);
      assert.doesNotMatch(sql, /one_off_event|JOIN person|FROM person/); assert.match(sql, /o.kind='sunday'/);
      if (state.unavailable) throw Error("private SQL diagnostic must not escape");
      if (state.invalidateDuringRead) state.version++;
      return { rows: [row] };
    }
    if (sql.includes("SELECT o.occurrence_id::text FROM occurrence o")) return { rows: state.allowed.map(occurrence_id => ({ occurrence_id })) };
    throw Error("Unexpected scripted SQL");
  }, release() {} }; } } as unknown as Pool;
  const auth: AuthContext = { session: async () => state.signedIn ? identity : null, currentSession: async () => state.current ? identity : null,
    csrfToken: () => "csrf", csrfAllows: () => true,
    requireSession: async (_request, reply) => { if (!state.signedIn) reply.code(401).send({ family: "forbidden" }); },
    ward: async (_tx, request) => { state.wards++; return state.current && request.headers["x-seats-ward"] === ward
      ? { ok: true, actor: { actorId: person, tenantId: ward, capabilities: ["member"] } }
      : { ok: false, status: 403, body: { family: "forbidden" } }; },
    refuse: (reply, refusal) => reply.code(refusal.status).send(refusal.body) };
  const app = Fastify(); registerOrdinaryOccurrenceRoutes(app, { pool, auth, clock: { now: () => new Date("2026-10-10T12:00:00Z") } });
  const get = (dates = "from=2026-10-01&to=2026-10-31", tenant = ward) => app.inject({ method: "GET", url: `/v1/demand/occurrences?${dates}`, headers: { "x-seats-ward": tenant } });
  return { app, state, get, row };
}
test("current permitted Sunday uses actual stored metadata and rechecks purpose before response", async () => {
  const h = await harness(); try { const response = await h.get(); assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { value: [h.row] }); assert.equal(response.headers["cache-control"], "no-store");
    assert.equal(h.state.queries.filter(sql => sql.includes("FROM identity_session")).length, 2);
  } finally { await h.app.close(); }
});
test("authorized empty picker never broadens to all membership Sundays", async () => {
  const h = await harness(); try { h.state.allowed = []; const response = await h.get(); assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { value: [] }); assert.equal(h.state.queries.some(sql => sql.includes("calendar:ordinary-picker")), false);
  } finally { await h.app.close(); }
});
test("invalid dates and signed-out requests do no protected data work", async () => {
  const h = await harness(); try { assert.equal((await h.get("from=2026-02-30&to=2026-10-31")).statusCode, 422);
    assert.equal(h.state.connects, 0); h.state.signedIn = false; const response = await h.get(); assert.equal(response.statusCode, 401);
    assert.equal(response.headers["cache-control"], "no-store"); assert.equal(h.state.connects, 0);
  } finally { await h.app.close(); }
});
test("revoked current session or foreign ward returns neutral bytes without metadata queries", async () => {
  for (const mode of ["revoked", "foreign"] as const) { const h = await harness(); try {
    if (mode === "revoked") h.state.current = false; const response = await h.get(undefined, mode === "foreign" ? id(9) : ward);
    assert.equal(response.statusCode, 403); assert.deepEqual(response.json(), { family: "forbidden" });
    assert.equal(h.state.queries.some(sql => sql.includes("calendar:ordinary-picker")), false);
  } finally { await h.app.close(); } }
});
test("authority/version change during metadata read discards rows; SQL failure is neutral unavailable", async () => {
  for (const mode of ["changed", "unavailable"] as const) { const h = await harness(); try {
    h.state.invalidateDuringRead = mode === "changed"; h.state.unavailable = mode === "unavailable"; const response = await h.get();
    assert.equal(response.statusCode, mode === "changed" ? 403 : 503); assert.doesNotMatch(response.body, /Stored synthetic venue|SQL diagnostic|occurrences/);
  } finally { await h.app.close(); } }
});
