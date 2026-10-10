/**
 * BL-003 v1 notice checks (A3; G1's notice half) on real PostgreSQL as seats_app under RLS.
 * Fixture: Mateo Salazar (14) with guardian Elena; Sofia Barros turns 18 on 2026-10-20 with Lucia.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { guardiansTold, must } from "@seats/people";
import { asActor, openHarness, ownerRows, seedConsent, seedHousehold, seedMember, type Harness } from "@seats/people/test-harness";
import { fixedClock } from "@seats/shared";
import { attestParent } from "@seats/people";
import { enqueueAssignmentNotices, planNotices } from "../src/index.ts";

const clock = fixedClock("2026-10-08T15:00:00.000Z");
let h: Harness;

before(async () => {
  h = await openHarness();
});

after(async () => {
  await h.close();
});

test("BL-003.A3 a linked, consented guardian is told of the teen's assigned ride and the teen's screen says so", async () => {
  const elena = await seedMember(h, { givenName: "Elena", birthDate: "1983-03-03", sex: "female", phone: "+15550103101", messageLanguage: "es" });
  const mateo = await seedMember(h, { givenName: "Mateo", birthDate: "2012-10-07", sex: "male", phone: "+15550103102", messageLanguage: "es" });
  await seedHousehold(h, [elena.actorId, mateo.actorId]);
  must(await asActor(h, elena, (tx) => attestParent(tx, elena, clock, mateo.actorId, "2026-10-08")));
  assert.deepEqual(await asActor(h, mateo, (tx) => guardiansTold(tx, mateo.actorId, "2026-10-11")), [], "control: no line before she consents");
  await seedConsent(h, elena.actorId, "+15550103101");
  const plan = await asActor(h, elena, (tx) => planNotices(tx, [mateo.actorId], "2026-10-11"));
  const hers = plan.find((entry) => entry.personId === elena.actorId);
  assert.equal(hers?.channel, "guardian");
  assert.equal(hers?.status, "receiving");
  await asActor(h, elena, (tx) => enqueueAssignmentNotices(tx, elena.tenantId, clock, "80000000-0000-4000-8000-000000000303", plan));
  const sent = await ownerRows<{ phone: string }>(h, "SELECT payload->>'phone' AS phone FROM domain_outbox WHERE payload->>'commitment_id' = '80000000-0000-4000-8000-000000000303'");
  assert.deepEqual(sent, [{ phone: "+15550103101" }], "Elena through her consented channel; Mateo has not consented");
  assert.deepEqual(await asActor(h, mateo, (tx) => guardiansTold(tx, mateo.actorId, "2026-10-11")), ["Elena is told about your rides."]);
});

test("BL-003.G1 (notice half) after Sofia turns 18, Lucia gets no notices of her rides, even in the same household", async () => {
  const lucia = await seedMember(h, { givenName: "Lucia", birthDate: "1975-02-02", sex: "female", phone: "+15550103140", messageLanguage: "es" });
  const sofia = await seedMember(h, { givenName: "Sofia", birthDate: "2008-10-20", sex: "female", phone: "+15550103141", messageLanguage: "es" });
  await seedHousehold(h, [lucia.actorId, sofia.actorId]);
  must(await asActor(h, lucia, (tx) => attestParent(tx, lucia, clock, sofia.actorId, "2026-10-08")));
  await seedConsent(h, lucia.actorId, "+15550103140");
  const before18 = await asActor(h, lucia, (tx) => planNotices(tx, [sofia.actorId], "2026-10-18"));
  assert.ok(before18.some((entry) => entry.personId === lucia.actorId), "control: before 18 she is told");
  const after18 = await asActor(h, lucia, (tx) => planNotices(tx, [sofia.actorId], "2026-10-25"));
  assert.ok(!after18.some((entry) => entry.personId === lucia.actorId));
  assert.deepEqual(await asActor(h, sofia, (tx) => guardiansTold(tx, sofia.actorId, "2026-10-25")), []);
});
