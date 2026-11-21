import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { apiPatch, configureApi, CSRF_HEADER, STALE, WARD_HEADER } from "./api.ts";
import { currentSession, signIn, signOut } from "./session.ts";

const endpoint = "/v1/account-entry/driver-facts";
const response = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
beforeEach(() => { signOut(); });

test("signed-out PATCH never starts a network or CSRF request", async () => {
  configureApi({ fetch: async () => { assert.fail("unexpected fetch"); } });
  assert.equal((await apiPatch(endpoint, { expectedRevision: 1, fullTimeMissionary: false })).status, 401);
});

test("PATCH captures explicit declaration and sends same-origin ward and CSRF once", async () => {
  signIn("ward-a");
  const body = { expectedRevision: 4, fullTimeMissionary: false };
  let mutations = 0;
  configureApi({ fetch: async (path, init) => {
    if (path === "/v1/auth/csrf") {
      body.expectedRevision = 99;
      body.fullTimeMissionary = true;
      return response(200, { csrfToken: "csrf-a" });
    }
    mutations++;
    assert.equal(path, endpoint);
    assert.equal(init.method, "PATCH");
    assert.equal(init.credentials, "same-origin");
    assert.equal(init.cache, "no-store");
    assert.equal((init.headers as Record<string, string>)[WARD_HEADER], "ward-a");
    assert.equal((init.headers as Record<string, string>)[CSRF_HEADER], "csrf-a");
    assert.deepEqual(JSON.parse(String(init.body)), { expectedRevision: 4, fullTimeMissionary: false });
    return response(200, { value: { revision: 5 } });
  }});
  assert.equal((await apiPatch(endpoint, body)).status, 200);
  assert.equal(mutations, 1);
});

test("missing CSRF holds PATCH without sending a mutation", async () => {
  signIn("ward-a");
  configureApi({ fetch: async (path) => {
    assert.equal(path, "/v1/auth/csrf");
    return response(503, {});
  }});
  assert.equal((await apiPatch(endpoint, { expectedRevision: 1, fullTimeMissionary: false })).status, 403);
});

test("ward switch during CSRF cannot send the old declaration", async () => {
  signIn("ward-a");
  configureApi({ fetch: async (path) => {
    assert.equal(path, "/v1/auth/csrf");
    signIn("ward-b");
    return response(200, { csrfToken: "old-token" });
  }});
  assert.equal(await apiPatch(endpoint, { expectedRevision: 1, fullTimeMissionary: false }), STALE);
});

test("late old-session 401 cannot sign out the new session or expose its body", async () => {
  signIn("ward-a");
  configureApi({ fetch: async (path) => {
    if (path === "/v1/auth/csrf") return response(200, { csrfToken: "csrf-a" });
    signIn("ward-b");
    return response(401, { private: "old-session-data" });
  }});
  assert.equal(await apiPatch(endpoint, { expectedRevision: 1, fullTimeMissionary: false }), STALE);
  assert.deepEqual(currentSession(), { signedIn: true, tenantId: "ward-b" });
});

test("neutral revision conflict is returned without mutation replay", async () => {
  signIn("ward-a");
  let attempts = 0;
  configureApi({ fetch: async (path) => {
    if (path === "/v1/auth/csrf") return response(200, { csrfToken: "csrf-a" });
    attempts++;
    return response(409, { error: "conflict" });
  }});
  assert.equal((await apiPatch(endpoint, { expectedRevision: 1, fullTimeMissionary: false })).status, 409);
  assert.equal(attempts, 1);
});

test("uncertain network outcome never automatically repeats the declaration", async () => {
  signIn("ward-a");
  let attempts = 0;
  configureApi({ fetch: async (path) => {
    if (path === "/v1/auth/csrf") return response(200, { csrfToken: "csrf-a" });
    attempts++;
    throw new Error("network lost after possible acceptance");
  }});
  assert.equal((await apiPatch(endpoint, { expectedRevision: 1, fullTimeMissionary: false })).status, 503);
  assert.equal(attempts, 1);
});
