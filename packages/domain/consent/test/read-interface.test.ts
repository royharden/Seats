/**
 * WP-02's read interface for other packages (added on request during integration), on real PostgreSQL as
 * seats_app under RLS, in the caller's ward context: (a) mayRequestFor, (b) travelerFacts / isAdultOn,
 * (c) textConsentFor / recipientStatus, (d) usableContact. Each answer has a contrasting case, and another
 * ward's people read as absent. Fixture date Thursday 2026-10-08; fictional Riverside and Lakeside wards.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { addHouseholdPerson, attestParent, isAdultOn, mayRequestFor, must, travelerFacts } from "@seats/people";
import { OTHER_WARD, asActor, openHarness, ownerRows, seedConsent, seedHousehold, seedMember, type Harness } from "@seats/people/test-harness";
import { fixedClock, type AuthorizedContext } from "@seats/shared";
import { recipientStatus, textConsentFor, usableContact } from "../src/index.ts";

const clock = fixedClock("2026-10-08T15:00:00.000Z");
const ON = "2026-10-11";
let h: Harness;
let mom: AuthorizedContext;
let teen: AuthorizedContext;
let neighbor: AuthorizedContext;
let lars: AuthorizedContext;
let kid = "";

before(async () => {
  h = await openHarness();
  mom = await seedMember(h, { givenName: "Marta", birthDate: "1980-01-01", sex: "female", phone: "+15550127001", messageLanguage: "en" });
  teen = await seedMember(h, { givenName: "Tiago", birthDate: "2011-01-01", sex: "male", phone: "+15550127002" });
  neighbor = await seedMember(h, { givenName: "Nina", birthDate: "1979-01-01", sex: "female", phone: "+15550127003" });
  lars = await seedMember(h, { givenName: "Lars", birthDate: "1980-01-01", sex: "male", phone: "+15550127004", tenantId: OTHER_WARD, messageLanguage: "en" });
  await seedHousehold(h, [mom.actorId, teen.actorId]);
  kid = must(
    await asActor(h, mom, (tx) =>
      addHouseholdPerson(tx, mom, clock, { givenName: "Bia", birthDate: "2018-06-06", sex: "female", carSeatNeed: "needed", iAmParentOrGuardian: true }, "2026-10-08"),
    ),
  ).personId;
  await seedConsent(h, mom.actorId, "+15550127001");
  await seedConsent(h, lars.actorId, "+15550127004", "web", OTHER_WARD);
});

after(async () => {
  await h.close();
});

test("(a) mayRequestFor: self, an adult for a household member, a live guardian; never a teen for a sibling or a neighbor", async () => {
  assert.equal(await asActor(h, mom, (tx) => mayRequestFor(tx, mom, kid, ON)), true, "an adult in the household");
  assert.equal(await asActor(h, teen, (tx) => mayRequestFor(tx, teen, teen.actorId, ON)), true, "oneself");
  assert.equal(await asActor(h, teen, (tx) => mayRequestFor(tx, teen, kid, ON)), false, "a 15-year-old for a sibling (F13)");
  assert.equal(await asActor(h, neighbor, (tx) => mayRequestFor(tx, neighbor, kid, ON)), false, "a neighbor");
  must(await asActor(h, neighbor, (tx) => attestParent(tx, neighbor, clock, kid, "2026-10-08")));
  assert.equal(await asActor(h, neighbor, (tx) => mayRequestFor(tx, neighbor, kid, ON)), true, "control: the same neighbor as a live guardian");
});

test("(b) travelerFacts and isAdultOn on a ward date; an other-ward person reads as missing", async () => {
  const facts = await asActor(h, mom, (tx) => travelerFacts(tx, [kid, teen.actorId, lars.actorId], ON));
  assert.deepEqual(facts[0], { personId: kid, sex: "female", age: 8, carSeatNeed: "needed", missing: [] });
  assert.equal(facts[1]?.age, 15);
  assert.deepEqual(facts[2]?.missing, ["sex", "birth_date", "car_seat_need"], "Lakeside's person is not visible from Riverside");
  assert.equal(await asActor(h, mom, (tx) => isAdultOn(tx, teen.actorId, ON)), false);
  assert.equal(await asActor(h, mom, (tx) => isAdultOn(tx, teen.actorId, "2029-01-01")), true, "control: on his 18th birthday");
});

test("(c) textConsentFor and recipientStatus: given, absent, stopped; another ward reads as absent", async () => {
  assert.equal(await asActor(h, mom, (tx) => textConsentFor(tx, mom.actorId, "+15550127001")), "given");
  assert.equal(await asActor(h, mom, (tx) => textConsentFor(tx, mom.actorId, "+15550127999")), "absent", "consent is per number");
  assert.deepEqual(await asActor(h, mom, (tx) => recipientStatus(tx, mom.actorId)), { status: "receiving", phone: "+15550127001" });
  assert.deepEqual(await asActor(h, mom, (tx) => recipientStatus(tx, teen.actorId)), { status: "consent absent", phone: "+15550127002" });
  assert.equal(await asActor(h, mom, (tx) => textConsentFor(tx, lars.actorId, "+15550127004")), "absent", "Lakeside's consent is invisible from Riverside");
  assert.deepEqual(await asActor(h, mom, (tx) => recipientStatus(tx, lars.actorId)), { status: "consent absent", phone: null });
  assert.equal(await asActor(h, lars, (tx) => textConsentFor(tx, lars.actorId, "+15550127004")), "given", "control: in his own ward");
  await ownerRows(h, "UPDATE text_consent SET state = 'stopped' WHERE person_id = $1::uuid", [mom.actorId]);
  assert.equal(await asActor(h, mom, (tx) => textConsentFor(tx, mom.actorId, "+15550127001")), "stopped");
  assert.equal((await asActor(h, mom, (tx) => recipientStatus(tx, mom.actorId))).status, "opted out");
});

test("(d) usableContact: a live sign-in number; nothing for a retired number or none; a shared number is flagged", async () => {
  assert.deepEqual(await asActor(h, mom, (tx) => usableContact(tx, mom.actorId)), { phone: "+15550127001", verified: true, signIn: true, shared: false });
  assert.equal(await asActor(h, mom, (tx) => usableContact(tx, kid)), null, "no number on record");
  await ownerRows(h, "UPDATE contact_point SET state = 'retired', retired_at = now() WHERE person_id = $1::uuid", [neighbor.actorId]);
  assert.equal(await asActor(h, mom, (tx) => usableContact(tx, neighbor.actorId)), null, "a retired number never counts");
  await ownerRows(
    h,
    `INSERT INTO contact_point (tenant_id, contact_id, person_id, kind, value, state, sign_in, added_by, created_at, verified_at)
     VALUES ($1::uuid, gen_random_uuid(), $2::uuid, 'phone', '+15550127001', 'verified', false, $2::uuid, now(), now())`,
    [mom.tenantId, kid],
  );
  assert.deepEqual(await asActor(h, mom, (tx) => usableContact(tx, kid)), { phone: "+15550127001", verified: true, signIn: false, shared: true }, "a texting-only copy of a shared phone");
  assert.equal((await asActor(h, mom, (tx) => usableContact(tx, mom.actorId)))?.shared, true, "and the owner's number is now flagged as shared too");
  assert.equal(await asActor(h, mom, (tx) => usableContact(tx, lars.actorId)), null, "another ward's person reads as having none");
});
