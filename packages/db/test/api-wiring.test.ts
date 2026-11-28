// CONSTRUCTION ONLY / NOT RUN: real DB setup/migrations and raw sign-in below remain held; ROOT must supply reviewed account-entry mounting without restoring denied raw routes or skipping assertions.
// The production bootstrap (apps/api/src/bootstrap/routes.ts buildApp, what main.ts runs) mounts every
// integrated package's routes with { pool, clock, auth }, and addition 012's app-level rules cover
// them: no-store on every response, a typed 422 for a body the server cannot parse, a neutral 404.
// WP-02's own suites mount the plugins on a test app; this proves the integration wiring itself.
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import pg from "pg";
import { fixedClock } from "@seats/shared";
import { createSessionServices } from "../../../apps/api/src/bootstrap/session-services.ts";
import { buildApp } from "../../../apps/api/src/bootstrap/routes.ts";
import { buildServer } from "../../../apps/api/src/bootstrap/server.ts";
import { migrate } from "../src/index.ts";
import { type ScratchDatabase, createScratchDatabase, migrationsDir, passwords } from "./support.ts";

const ORIGIN = "http://127.0.0.1:3200";
const MIGRATIONS = ["0001_foundation", "0002_identity_worker", "0003_tenant_rls_authorize", "0004_people", "0005_identity_forced_rls", "0006_matching_calendar_core", "0007_confirmed_demand_core", "0008_supply_matching_core"];
// WP-02 (f143569) routes, by method and path.
const WP02_ROUTES: Array<[string, string]> = [
  ["GET", "/v1/me"],
  ["POST", "/v1/household/people"],
  ["POST", "/v1/household/offers"],
  ["POST", "/v1/household/offers/accept"],
  ["POST", "/v1/household/leave"],
  ["POST", "/v1/invitations"],
  ["POST", "/v1/entries"],
  ["POST", "/v1/no-phone/arrangements"],
  ["POST", "/v1/consent/web"],
  ["GET", "/v1/consent/mine"],
  ["POST", "/v1/consent/dispute"],
  ["POST", "/v1/consent/verbal"],
  ["GET", "/v1/claims"],
  ["POST", "/v1/claims"],
  ["POST", "/v1/activation"],
  ["POST", "/v1/join"],
  ["POST", "/v1/join/approved"],
  ["POST", "/v1/me/number"],
];
let db: ScratchDatabase;
let appPool: pg.Pool;

before(async () => {
  db = await createScratchDatabase("api_wiring");
  assert.deepEqual(await migrate(db.ownerUrl, migrationsDir, await passwords()), MIGRATIONS);
  appPool = new pg.Pool({ connectionString: db.appUrl, max: 4 });
});

after(async () => {
  await appPool?.end();
  await db?.drop();
});

function options() {
  const { auth, sessionResolver } = createSessionServices({ pool: appPool, secret: "api-wiring-test-secret-0123456789abcdef", publicOrigin: ORIGIN, otp: { sendOtp: async () => {} }, secureCookies: false });
  return { pool: appPool, clock: fixedClock("2026-10-11T15:00:00.000Z"), auth, sessionResolver, publicOrigin: ORIGIN, requiredMigrations: MIGRATIONS };
}

test("the production app mounts every WP-02 route; the bare foundation server does not", async () => {
  // what_bug_this_catches: plugins registered only in WP-02's test app, never in what main.ts runs.
  const app = await buildApp(options());
  const bare = await buildServer(options());
  try {
    await app.ready();
    await bare.ready();
    for (const [method, url] of WP02_ROUTES) {
      assert.equal(app.hasRoute({ method: method as "GET", url }), true, `${method} ${url}`);
      assert.equal(bare.hasRoute({ method: method as "GET", url }), false, `${method} ${url} (control)`);
    }
    assert.deepEqual((await app.inject({ method: "GET", url: "/v1/ready" })).json(), { ready: true, service: "api", database: "ok" });
  } finally {
    await app.close();
    await bare.close();
  }
});

test("addition 012 holds on the mounted routes: no-store, typed 422, neutral 404", async () => {
  // what_bug_this_catches: app-level response rules that cover the foundation's routes but not the
  // plugins registered after them.
  const app = await buildApp(options());
  try {
    const anonymous = await app.inject({ method: "GET", url: "/v1/me", headers: { origin: ORIGIN } });
    assert.equal(anonymous.statusCode, 401, anonymous.body);
    const malformed = await app.inject({ method: "POST", url: "/v1/household/people", headers: { origin: ORIGIN, "content-type": "application/json" }, payload: "{not json" });
    assert.deepEqual([malformed.statusCode, malformed.json()], [422, { error: "invalid_request" }]);
    const missing = await app.inject({ method: "GET", url: "/v1/no-such-route" });
    // Design decision 008 item 10: unknown paths and methods under a plugin's prefix get the same 404.
    const underPrefix = await app.inject({ method: "GET", url: "/v1/household/no-such-route" });
    const wrongMethod = await app.inject({ method: "DELETE", url: "/v1/household/people" });
    const wrongMethodRead = await app.inject({ method: "PUT", url: "/v1/consent/mine" });
    for (const response of [missing, underPrefix, wrongMethod, wrongMethodRead]) {
      assert.deepEqual([response.statusCode, response.json()], [404, { error: "not_found" }], response.body);
    }
    for (const response of [anonymous, malformed, missing, underPrefix, wrongMethod, wrongMethodRead]) {
      assert.equal(response.headers["cache-control"], "no-store", `${response.statusCode}`);
    }
  } finally {
    await app.close();
  }
});

test("an unexpected error on a mounted route is the app's neutral 500", async () => {
  // what_bug_this_catches: database or stack text leaking from a plugin route once the pool fails.
  // Sessions live on the real pool; the routes' own database work goes to a pool that cannot connect.
  const deadPool = new pg.Pool({ connectionString: "postgres://seats_app:x@127.0.0.1:1/none", connectionTimeoutMillis: 300 });
  const codes = new Map<string, string>();
  const { auth, sessionResolver } = createSessionServices({ pool: appPool, secret: "api-wiring-test-secret-0123456789abcdef", publicOrigin: ORIGIN, otp: { sendOtp: async (to, code) => void codes.set(to, code) }, secureCookies: false });
  const app = await buildApp({ pool: deadPool, clock: fixedClock("2026-10-11T15:00:00.000Z"), auth, sessionResolver, publicOrigin: ORIGIN, requiredMigrations: MIGRATIONS });
  try {
    const headers = { host: new URL(ORIGIN).host, origin: ORIGIN, "content-type": "application/json" };
    const phone = "+15555550301";
    assert.equal((await app.inject({ method: "POST", url: "/v1/auth/phone-number/send-otp", headers, payload: { phoneNumber: phone } })).statusCode, 200);
    const verified = await app.inject({ method: "POST", url: "/v1/auth/phone-number/verify", headers, payload: { phoneNumber: phone, code: codes.get(phone) } });
    const setCookie = verified.headers["set-cookie"];
    const cookie = (Array.isArray(setCookie) ? setCookie : [setCookie ?? ""]).map((value) => value.split(";")[0]).join("; ");
    assert.match(cookie, /seats\.session_token=/);
    const response = await app.inject({ method: "GET", url: "/v1/claims", headers: { origin: ORIGIN, cookie } });
    assert.deepEqual([response.statusCode, response.json()], [500, { error: "internal" }], response.body);
    assert.doesNotMatch(response.body, /ECONNREFUSED|127\.0\.0\.1:1|stack|at /);
    assert.equal(response.headers["cache-control"], "no-store");
  } finally {
    await app.close();
    await deadPool.end();
  }
});
