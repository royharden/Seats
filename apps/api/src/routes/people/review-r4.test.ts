/**
 * Regression tests for review RV0137 of slice D (at f8a9542): F19 (dates that decide authority come
 * from the server), F20 (sign-out bound to the caller), F21 (one neutral 404 for "not yours" and "not
 * found") and F22 (typed 422 for malformed ids, neutral no-store 500, no-store on every response).
 * Real PostgreSQL through Fastify inject; sessions through the sign-in routes with mock delivery.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";
import { setTransactionContext } from "@seats/db";
import { fixedClock, type AuthorizedContext } from "@seats/shared";
import { FakeVerifySink } from "../../../../../packages/domain/auth/src/index.ts";
import { OTHER_WARD, anonymous, openHarness, ownerRows, seedHousehold, seedMember, type Harness } from "../../../../../packages/domain/people/test/harness.ts";
import { registerAuthRoutes } from "../auth/index.ts";
import { registerConsentRoutes } from "../consent/index.ts";
import { INTERNAL_ERROR, INVALID_ID } from "./http.ts";
import { registerPeopleRoutes } from "./index.ts";

const clock = fixedClock("2026-10-08T15:00:00.000Z");
const sink = new FakeVerifySink();
let h: Harness;
let app: FastifyInstance;

async function call(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, token: string | null, payload?: object) {
  const response = await app.inject({ method, url, payload, headers: token ? { authorization: `Bearer ${token}` } : {} });
  return { status: response.statusCode, cache: response.headers["cache-control"], body: response.json() as Record<string, unknown>, raw: response.body };
}

async function member(name: string, phone: string, extra: Partial<Parameters<typeof seedMember>[1]> = {}): Promise<{ ctx: AuthorizedContext; token: string }> {
  const ctx = await seedMember(h, { givenName: name, birthDate: "1980-01-01", sex: "unspecified", phone, ...extra });
  const asked = await call("POST", "/v1/auth/code", null, { kind: "phone", value: phone });
  const challengeId = (asked.body.value as { challengeId: string }).challengeId;
  const verified = await call("POST", "/v1/auth/verify", null, { challengeId, code: sink.lastCode(phone) ?? "" });
  return { ctx, token: (verified.body.value as { sessionToken: string }).sessionToken };
}

before(async () => {
  h = await openHarness();
  app = Fastify({ logger: false });
  registerPeopleRoutes(app, { pool: h.appPool, clock });
  registerConsentRoutes(app, { pool: h.appPool, clock });
  registerAuthRoutes(app, { pool: h.appPool, clock, verify: sink });
  app.get("/test-only/boom", async () => {
    throw new Error("internal detail: relation secret_table does not exist");
  });
  await app.ready();
});

after(async () => {
  await app.close();
  await h.close();
});

test("F19: a teen sending a future 'on' cannot add household people; eligibility ignores '?on='", async () => {
  const teen = await member("Tiago", "+15550125001", { birthDate: "2011-01-01" });
  const mom = await member("Marta", "+15550125002");
  await seedHousehold(h, [mom.ctx.actorId, teen.ctx.actorId]);
  const forged = await call("POST", "/v1/household/people", teen.token, { givenName: "Friend", birthDate: "2011-02-02", sex: "male", carSeatNeed: "none", on: "2040-01-01" });
  assert.equal(forged.status, 403, forged.raw);
  assert.equal((await ownerRows(h, "SELECT 1 FROM people_profile WHERE given_name = 'Friend'")).length, 0);
  const future = await call("GET", `/v1/people/${teen.ctx.actorId}/driver-eligibility?on=2040-01-01`, teen.token);
  assert.equal(future.status, 422);
  assert.equal(future.body.message, "Drivers must be 18 or older.");
  const control = await call("POST", "/v1/household/people", mom.token, { givenName: "Baby", birthDate: "2024-01-01", sex: "female", carSeatNeed: "needed" });
  assert.equal(control.status, 200, "control: the adult adds a person on the server's date");
});

test("F20: another ward's transaction cannot end a Riverside session, even holding its token; the stored hash opens nothing", async () => {
  const rita = await member("Rita", "+15550125011");
  const lars = await seedMember(h, { givenName: "Lars", birthDate: "1980-01-01", sex: "male", tenantId: OTHER_WARD });
  const hash = (await ownerRows<{ token_hash: string }>(h, "SELECT token_hash FROM auth_session WHERE person_id = $1::uuid", [rita.ctx.actorId]))[0]?.token_hash ?? "";
  for (const presented of [rita.token, hash]) {
    const ended = await anonymous(h, async (tx) => {
      await setTransactionContext(tx, lars);
      return (await tx.query<{ ended: boolean }>("SELECT seats_auth_end_session($1) AS ended", [presented]))[0]?.ended;
    });
    assert.equal(ended, false);
  }
  assert.equal((await call("GET", "/v1/me", rita.token)).status, 200, "her session survives");
  const own = await call("POST", "/v1/auth/sign-out", rita.token, {});
  assert.deepEqual(own.body, { value: { signedOut: true } }, "control: she ends her own");
  assert.equal((await call("GET", "/v1/me", rita.token)).status, 401);
  assert.equal((await call("POST", "/v1/auth/sign-out", null, {})).status, 401, "sign-out authenticates first");
});

test("F21: 'not yours' and 'not found' are the same 404 body, naming nobody", async () => {
  const ana = await member("Ana", "+15550125021");
  const carlota = await member("Carlota", "+15550125022");
  const notYours = await call("PATCH", `/v1/people/${carlota.ctx.actorId}/facts`, ana.token, { expectedRevision: 1, patch: { sex: null } });
  const notFound = await call("PATCH", `/v1/people/${randomUUID()}/facts`, ana.token, { expectedRevision: 1, patch: { sex: null } });
  assert.equal(notYours.status, 404);
  assert.deepEqual(notYours.body, notFound.body);
  assert.doesNotMatch(notYours.raw, /Carlota/);
  const langA = await call("GET", `/v1/people/${carlota.ctx.actorId}/languages`, ana.token);
  const langB = await call("GET", `/v1/people/${randomUUID()}/languages`, ana.token);
  assert.deepEqual([langA.status, langA.body], [langB.status, langB.body]);
});

test("F22: malformed ids are a typed 422, unhandled errors a neutral 500, and every response is no-store", async () => {
  const ivy = await member("Ivy", "+15550125031");
  const ok = await call("GET", "/v1/me", ivy.token);
  assert.equal(ok.status, 200);
  assert.equal(ok.cache, "no-store", "200");
  const malformed = await call("GET", "/v1/people/not-a-uuid", ivy.token);
  assert.equal(malformed.status, 422);
  assert.deepEqual(malformed.body, INVALID_ID);
  assert.equal(malformed.cache, "no-store", "422");
  assert.doesNotMatch(malformed.raw, /22P02|invalid input syntax/);
  const unauthenticated = await call("GET", "/v1/me", null);
  assert.equal(unauthenticated.cache, "no-store", "401");
  const missing = await call("GET", "/v1/no-such-route", ivy.token);
  assert.equal(missing.status, 404);
  assert.equal(missing.cache, "no-store", "404");
  const boom = await call("GET", "/test-only/boom", null);
  assert.equal(boom.status, 500);
  assert.deepEqual(boom.body, INTERNAL_ERROR);
  assert.doesNotMatch(boom.raw, /secret_table|internal detail/);
  assert.equal(boom.cache, "no-store", "500");
});
