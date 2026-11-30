/** Supplementary HTTP regressions with a scripted DB/session boundary; not Postgres or browser proof. */
import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify from "fastify";
import { fixedClock } from "@seats/shared";
import { applyResponsePolicies } from "../../platform/http.ts";
import { registerPeopleRoutes } from "./index.ts";
import type { RouteDeps } from "./http.ts";
import { REFUSED, type AuthContext } from "../../platform/session.ts";

const PERSON = "10000000-0000-4000-8000-000000000011";
const WARD = "10000000-0000-4000-8000-000000000001";
const OTHER_WARD = "10000000-0000-4000-8000-000000000002";
const USER = "10000000-0000-4000-8000-000000000021";
const SESSION = "10000000-0000-4000-8000-000000000022";

async function harness(profile: boolean, signedIn = true, member = true) {
  const app = Fastify();
  let profileReads = 0;
  const pool = {
    connect: async () => ({
      release() {},
      async query(sql: string, params: unknown[] = []) {
        if (/seats_authorize/.test(sql)) return { rows: member && params[1] === WARD ? [{ person_id: PERSON, tenant_id: WARD, capabilities: ["member"] }] : [] };
        if (/FROM people_profile/.test(sql)) {
          profileReads++;
          assert.equal(params[0], PERSON, "only the authorized actor is read");
          return { rows: profile ? [{ person_id: PERSON, given_name: "Own name" }] : [] };
        }
        if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(sql) || /seats_set_context/.test(sql)) return { rows: [] };
        throw new Error(`Unexpected query: ${sql}`);
      },
    }),
  } as unknown as RouteDeps["pool"];
  const auth = { api: { getSession: async () => signedIn ? { user: { id: PERSON } } : null } } as unknown as RouteDeps["auth"];
  // The people routes read the server's canonical session context (buildServer installs it as
  // app.seatsAuth). This scripted one keeps the member and ward decision on the fake database:
  // ward() asks seats_authorize for the signed-in user and the named ward, as the real one does.
  const identity = { userId: USER, sessionId: SESSION };
  const seatsAuth: Partial<AuthContext> = {
    session: async () => (signedIn ? identity : null),
    currentSession: async () => (signedIn ? identity : null),
    csrfAllows: () => true,
    async ward(tx, _request, ward) {
      if (!signedIn) return { ok: false, status: 401, body: REFUSED };
      const rows = await tx.query<{ person_id: string; tenant_id: string; capabilities: string[] }>(
        "SELECT person_id::text, tenant_id::text, capabilities FROM seats_authorize($1::uuid, $2::uuid)", [USER, ward]);
      const row = rows[0];
      return row ? { ok: true, actor: { actorId: row.person_id, tenantId: row.tenant_id, capabilities: row.capabilities } } : { ok: false, status: 403, body: REFUSED };
    },
  };
  app.decorate("seatsAuth", seatsAuth as AuthContext);
  applyResponsePolicies(app);
  registerPeopleRoutes(app, { pool, auth, clock: fixedClock("2026-10-08T15:00:00Z") });
  return { app, profileReads: () => profileReads };
}

test("profile-needed HTTP: authorized member with no profile receives recoverable typed setup state", async () => {
  const h = await harness(false);
  try {
    const response = await h.app.inject({ url: "/v1/me", headers: { "x-seats-ward": WARD } });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { value: { personId: PERSON, state: "profile-needed" } });
    assert.equal(response.headers["cache-control"], "no-store");
    assert.equal(h.profileReads(), 1);
  } finally { await h.app.close(); }
});

test("profile-needed HTTP: existing response stays compatible and client person selection is ignored", async () => {
  const h = await harness(true);
  try {
    const response = await h.app.inject({ url: `/v1/me?personId=${OTHER_WARD}`, headers: { "x-seats-ward": WARD } });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { value: { personId: PERSON, givenName: "Own name" } });
  } finally { await h.app.close(); }
});

test("profile-needed HTTP: no profile read or setup identity before sign-in and ward membership authorization", async () => {
  for (const [signedIn, member, ward, status] of [[false, true, WARD, 401], [true, true, OTHER_WARD, 403], [true, false, WARD, 403]] as const) {
    const h = await harness(false, signedIn, member);
    try {
      const response = await h.app.inject({ url: "/v1/me", headers: { "x-seats-ward": ward } });
      assert.equal(response.statusCode, status);
      assert.equal(response.headers["cache-control"], "no-store");
      assert.equal(h.profileReads(), 0);
      assert.doesNotMatch(response.body, /profile-needed|10000000-0000-4000-8000-000000000011/);
    } finally { await h.app.close(); }
  }
});
