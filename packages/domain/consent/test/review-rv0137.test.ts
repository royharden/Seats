/**
 * Regression tests for review RV0137 of slice A, findings F4 and F5, on real PostgreSQL as seats_app.
 * Fixture Thursday 2026-10-08; Sunday 2026-10-11; leader Sam Park; fictional data.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { addHouseholdPerson, must } from "@seats/people";
import { asActor, openHarness, ownerRows, seedConsent, seedHousehold, seedMember, type Harness } from "@seats/people/test-harness";
import { fixedClock, type AuthorizedContext } from "@seats/shared";
import { correctRecordNumber, householdLine, planNotices, recordVerbalOk } from "../src/index.ts";

const clock = fixedClock("2026-10-08T15:00:00.000Z");
let h: Harness;
let sam: AuthorizedContext;
let rafael: AuthorizedContext;

before(async () => {
  h = await openHarness();
  sam = await seedMember(h, { givenName: "Sam", birthDate: "1970-07-07", sex: "male", capabilities: ["member", "super-leader"] });
  rafael = await seedMember(h, { givenName: "Rafael", birthDate: "1984-01-20", sex: "male", phone: "+15550198001" });
});

after(async () => {
  await h.close();
});

test("F4: a verbal OK is refused for a number not on the person's record, and nothing is queued", async () => {
  const carla = must(
    await asActor(h, rafael, (tx) =>
      addHouseholdPerson(tx, rafael, clock, { givenName: "Carla", birthDate: "1986-03-03", sex: "female", carSeatNeed: "none", phone: "+15550198002" }, "2026-10-08"),
    ),
  ).personId;
  const typo = await asActor(h, sam, (tx) => recordVerbalOk(tx, sam, clock, { personId: carla, phone: "+15550198099" }));
  assert.equal(typo.ok ? "" : typo.reason, "number");
  assert.equal((await ownerRows(h, "SELECT 1 FROM domain_outbox WHERE payload->>'phone' = '+15550198099'")).length, 0, "no text to the stranger");
  assert.equal((await ownerRows(h, "SELECT 1 FROM text_consent WHERE person_id = $1::uuid", [carla])).length, 0);
  must(await asActor(h, sam, (tx) => recordVerbalOk(tx, sam, clock, { personId: carla, phone: "+15550198002" })));
  assert.equal((await ownerRows(h, "SELECT 1 FROM domain_outbox WHERE payload->>'phone' = '+15550198002'")).length, 1, "control: the number on record works");
});

test("F4: nobody under 14 gets a verbal OK recorded", async () => {
  const child = must(
    await asActor(h, rafael, (tx) =>
      addHouseholdPerson(tx, rafael, clock, { givenName: "Lia", birthDate: "2015-05-05", sex: "female", carSeatNeed: "none", phone: "+15550198011" }, "2026-10-08"),
    ),
  ).personId;
  const refused = await asActor(h, sam, (tx) => recordVerbalOk(tx, sam, clock, { personId: child, phone: "+15550198011" }));
  assert.equal(refused.ok ? "" : refused.reason, "under-14");
  assert.equal((await ownerRows(h, "SELECT 1 FROM domain_outbox WHERE payload->>'phone' = '+15550198011'")).length, 0);
});

test("F5: a claimed adult who declined a birth date still gets their own notice (BL-011 A2, BL-005 A1)", async () => {
  const dana = await seedMember(h, { givenName: "Dana", birthDate: null, sex: "unspecified", phone: "+15550198021", messageLanguage: "en" });
  await seedHousehold(h, [dana.actorId]);
  await seedConsent(h, dana.actorId, "+15550198021");
  const plan = await asActor(h, dana, (tx) => planNotices(tx, [dana.actorId], "2026-10-11"));
  const own = plan.find((entry) => entry.personId === dana.actorId && entry.channel === "own");
  assert.equal(own?.status, "receiving");
  assert.equal(householdLine(own ?? (undefined as never)), null);
  const minor = await seedMember(h, { givenName: "Kid", birthDate: "2015-01-01", sex: "male", phone: "+15550198022", messageLanguage: "en" });
  await seedConsent(h, minor.actorId, "+15550198022");
  const childPlan = await asActor(h, minor, (tx) => planNotices(tx, [minor.actorId], "2026-10-11"));
  assert.ok(!childPlan.some((entry) => entry.personId === minor.actorId), "control: a known age under 14 still gets no own channel");
});

test("F13 (second review): a 15-year-old cannot correct a sibling's number; the adult can", async () => {
  const parent = await seedMember(h, { givenName: "Marta", birthDate: "1980-01-01", sex: "female", phone: "+15550198031" });
  const teen = await seedMember(h, { givenName: "Tiago", birthDate: "2011-01-01", sex: "male", phone: "+15550198032" });
  await seedHousehold(h, [parent.actorId, teen.actorId]);
  const sibling = must(
    await asActor(h, parent, (tx) =>
      addHouseholdPerson(tx, parent, clock, { givenName: "Bia", birthDate: "2017-06-06", sex: "female", carSeatNeed: "none", phone: "+15550198033", iAmParentOrGuardian: true }, "2026-10-08"),
    ),
  ).personId;
  const byTeen = await asActor(h, teen, (tx) => correctRecordNumber(tx, teen, clock, { personId: sibling, phone: "+15550198034", misdelivered: false }));
  assert.equal(byTeen.ok ? "" : byTeen.family, "not_found");
  assert.equal((await ownerRows(h, "SELECT 1 FROM contact_point WHERE value = '+15550198034'")).length, 0);
  must(await asActor(h, parent, (tx) => correctRecordNumber(tx, parent, clock, { personId: sibling, phone: "+15550198034", misdelivered: false })));
});