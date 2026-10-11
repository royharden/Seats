/**
 * I-D14-integration-note-001: a linked member without a WP-02 profile is authorized but needs setup.
 * Uses production route wiring, real foundation phone-code sessions and the isolated d02 Postgres.
 * Covers BL-004.G1/G2 account boundaries; does not claim browser or SMS-provider-sink proof.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { fixedClock } from "@seats/shared";
import { openHarness, ownerRows, seedMember, type Harness } from "@seats/people/test-harness";
import { openTestApp, type TestApp } from "./test-app.ts";

const clock = fixedClock("2026-10-08T15:00:00.000Z");
let h: Harness;
let app: TestApp;

before(async () => {
  h = await openHarness();
  app = await openTestApp(h, clock);
});

after(async () => {
  await app.close();
  await h.close();
});

test("profile-needed: authorized linked member gets an explicit setup state without invented profile facts", async () => {
  const member = await seedMember(h, { givenName: "Foundation member", birthDate: null, phone: "+15550128101" });
  const session = await app.signIn("+15550128101", member.tenantId);
  // Model a pre-0004 foundation member: identity/link/membership remain, WP-02 rows do not.
  await ownerRows(h, "DELETE FROM contact_point WHERE tenant_id = $1::uuid AND person_id = $2::uuid", [member.tenantId, member.actorId]);
  await ownerRows(h, "DELETE FROM people_profile WHERE tenant_id = $1::uuid AND person_id = $2::uuid", [member.tenantId, member.actorId]);
  const response = await app.call("GET", "/v1/me", session);
  assert.equal(response.status, 200, response.raw);
  assert.deepEqual(response.body, { value: { personId: member.actorId, state: "profile-needed" } });
  assert.equal(response.cache, "no-store");
  assert.equal((await ownerRows(h, "SELECT 1 FROM people_profile WHERE person_id = $1::uuid", [member.actorId])).length, 0, "GET does not invent a profile");
});

test("profile-needed: an existing profile keeps its response and cannot be selected through a query parameter", async () => {
  const member = await seedMember(h, { givenName: "Own name", birthDate: "1980-01-01", phone: "+15550128102" });
  const other = await seedMember(h, { givenName: "Other name", birthDate: "1980-01-01", phone: "+15550128103" });
  const session = await app.signIn("+15550128102", member.tenantId);
  const response = await app.call("GET", `/v1/me?personId=${other.actorId}`, session);
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, { value: { personId: member.actorId, givenName: "Own name" } });
  assert.equal(response.cache, "no-store");
});

test("profile-needed: missing profile never grants a signed-out, wrong-ward or revoked member a setup identity", async () => {
  const member = await seedMember(h, { givenName: "Revoked member", birthDate: null, phone: "+15550128104" });
  const session = await app.signIn("+15550128104", member.tenantId);
  await ownerRows(h, "DELETE FROM contact_point WHERE tenant_id = $1::uuid AND person_id = $2::uuid", [member.tenantId, member.actorId]);
  await ownerRows(h, "DELETE FROM people_profile WHERE tenant_id = $1::uuid AND person_id = $2::uuid", [member.tenantId, member.actorId]);
  const signedOut = await app.call("GET", "/v1/me", null);
  const wrongWard = await app.call("GET", "/v1/me", { ...session, ward: randomUUID() });
  await ownerRows(h, "DELETE FROM membership WHERE tenant_id = $1::uuid AND person_id = $2::uuid", [member.tenantId, member.actorId]);
  const revoked = await app.call("GET", "/v1/me", session);
  assert.equal(signedOut.status, 401);
  assert.equal(wrongWard.status, 403);
  assert.deepEqual([revoked.status, revoked.body], [wrongWard.status, wrongWard.body]);
  for (const denied of [signedOut, wrongWard, revoked]) {
    assert.equal(denied.cache, "no-store");
    assert.doesNotMatch(denied.raw, /profile-needed|Revoked member/);
    assert.doesNotMatch(denied.raw, new RegExp(member.actorId));
  }
});
