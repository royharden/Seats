/**
 * Regression tests for review RV0137 of slice D (at f8a9542), carried onto the integrated foundation
 * (rulings decisions.T2-008, T2-009): F19 (dates that decide authority come from the server), F20 (a
 * sign-out ends only the presenting session; WP-02 no longer has a sign-out of its own), F21 (one neutral
 * 404 for "not yours" and "not found") and F22 / card addition 012 (typed 422 for malformed ids, neutral
 * no-store 500, no-store on every response). Real PostgreSQL through Fastify inject, cookie sessions.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { fixedClock, type AuthorizedContext } from "@seats/shared";
import { anonymous, openHarness, ownerRows, seedHousehold, seedMember, type Harness } from "@seats/people/test-harness";
import { INTERNAL, NOT_FOUND } from "../../platform/http.ts";
import { INVALID_ID } from "./http.ts";
import { openTestApp, type Session, type TestApp } from "./test-app.ts";

const clock = fixedClock("2026-10-08T15:00:00.000Z");
let h: Harness;
let t: TestApp;

async function member(name: string, phone: string, extra: Partial<Parameters<typeof seedMember>[1]> = {}): Promise<{ ctx: AuthorizedContext; session: Session }> {
  const ctx = await seedMember(h, { givenName: name, birthDate: "1980-01-01", sex: "unspecified", phone, ...extra });
  return { ctx, session: await t.signIn(phone, ctx.tenantId) };
}

before(async () => {
  h = await openHarness();
  t = await openTestApp(h, clock, (app) => {
    app.get("/test-only/boom", async () => {
      throw new Error("internal detail: relation secret_table does not exist");
    });
  });
});

after(async () => {
  await t.close();
  await h.close();
});

test("F19: a teen sending a future 'on' cannot add household people; eligibility ignores '?on='", async () => {
  const teen = await member("Tiago", "+15550125001", { birthDate: "2011-01-01" });
  const mom = await member("Marta", "+15550125002");
  await seedHousehold(h, [mom.ctx.actorId, teen.ctx.actorId]);
  const forged = await t.call("POST", "/v1/household/people", teen.session, { givenName: "Friend", birthDate: "2011-02-02", sex: "male", carSeatNeed: "none", on: "2040-01-01" });
  assert.equal(forged.status, 403, forged.raw);
  assert.equal((await ownerRows(h, "SELECT 1 FROM people_profile WHERE given_name = 'Friend'")).length, 0);
  const future = await t.call("GET", `/v1/people/${teen.ctx.actorId}/driver-eligibility?on=2040-01-01`, teen.session);
  assert.equal(future.status, 422);
  assert.equal(future.body.message, "Drivers must be 18 or older.");
  const control = await t.call("POST", "/v1/household/people", mom.session, { givenName: "Baby", birthDate: "2024-01-01", sex: "female", carSeatNeed: "needed" });
  assert.equal(control.status, 200, "control: the adult adds a person on the server's date");
});

test("F20: WP-02 has no sign-out of its own; one member's foundation sign-out ends only her own session", async () => {
  await assert.rejects(anonymous(h, (tx) => tx.query("SELECT seats_auth_end_session('x')")), /does not exist/);
  const rita = await member("Rita", "+15550125011");
  const ruth = await member("Ruth", "+15550125012");
  assert.equal((await t.call("POST", "/v1/auth/sign-out", ruth.session, {})).status, 200);
  assert.equal((await t.call("GET", "/v1/me", rita.session)).status, 200, "Rita's session survives Ruth's sign-out");
  assert.equal((await t.call("GET", "/v1/me", ruth.session)).status, 401);
  assert.equal((await t.call("POST", "/v1/auth/sign-out", rita.session, {})).status, 200, "control: she ends her own");
  assert.equal((await t.call("GET", "/v1/me", rita.session)).status, 401);
});

test("F21: 'not yours' and 'not found' are the same 404 body, naming nobody", async () => {
  const ana = await member("Ana", "+15550125021");
  const carlota = await member("Carlota", "+15550125022");
  const notYours = await t.call("PATCH", `/v1/people/${carlota.ctx.actorId}/facts`, ana.session, { expectedRevision: 1, patch: { sex: null } });
  const notFound = await t.call("PATCH", `/v1/people/${randomUUID()}/facts`, ana.session, { expectedRevision: 1, patch: { sex: null } });
  assert.equal(notYours.status, 404);
  assert.deepEqual(notYours.body, notFound.body);
  assert.doesNotMatch(notYours.raw, /Carlota/);
  const langA = await t.call("GET", `/v1/people/${carlota.ctx.actorId}/languages`, ana.session);
  const langB = await t.call("GET", `/v1/people/${randomUUID()}/languages`, ana.session);
  assert.deepEqual([langA.status, langA.body], [langB.status, langB.body]);
});

test("F22 / addition 012: malformed ids are a typed 422, unhandled errors a neutral 500, and every response is no-store", async () => {
  const ivy = await member("Ivy", "+15550125031");
  const ok = await t.call("GET", "/v1/me", ivy.session);
  assert.equal(ok.status, 200);
  assert.equal(ok.cache, "no-store", "200");
  const malformed = await t.call("GET", "/v1/people/not-a-uuid", ivy.session);
  assert.equal(malformed.status, 422);
  assert.deepEqual(malformed.body, INVALID_ID);
  assert.equal(malformed.cache, "no-store", "422");
  assert.doesNotMatch(malformed.raw, /22P02|invalid input syntax/);
  for (const [method, url, payload] of [
    ["POST", "/v1/consent/verbal", { personId: "x'; --", phone: "+15550125031" }],
    ["POST", "/v1/no-phone/arrangements", { personId: "nope" }],
    ["GET", "/v1/consent/roster?ids=not-a-uuid", undefined],
    ["POST", "/v1/claims", { personId: 42 }],
  ] as const) {
    const bad = await t.call(method, url, ivy.session, payload);
    assert.equal(bad.status, 422, url);
    assert.deepEqual(bad.body, INVALID_ID, url);
    assert.doesNotMatch(bad.raw, /22P02|invalid input syntax/, url);
  }
  const unauthenticated = await t.call("GET", "/v1/me", null);
  assert.equal(unauthenticated.cache, "no-store", "401");
  const wrongWard = await t.call("GET", "/v1/me", { ...ivy.session, ward: randomUUID() });
  assert.equal(wrongWard.status, 403);
  assert.equal(wrongWard.cache, "no-store", "403");
  const missing = await t.call("GET", "/v1/no-such-route", ivy.session);
  assert.equal(missing.status, 404);
  assert.deepEqual(missing.body, NOT_FOUND, "review N14: the app's neutral not-found");
  assert.equal(missing.cache, "no-store", "404");
  const secretInUrl = await t.call("GET", "/v1/no-such-route?statusToken=secret-token-value", ivy.session);
  assert.doesNotMatch(secretInUrl.raw, /secret-token-value|no-such-route/, "review N14: the URL is not echoed");
  const boom = await t.call("GET", "/test-only/boom", null);
  assert.equal(boom.status, 500);
  assert.deepEqual(boom.body, INTERNAL, "the app's neutral 500");
  assert.doesNotMatch(boom.raw, /secret_table|internal detail/);
  assert.equal(boom.cache, "no-store", "500");
});
