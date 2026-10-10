/**
 * Regression tests for the second review of WP-02 (RV0137 at e3c4b42): F13 (household authority is
 * for adults; a teen acts for themselves only), F14 (a refused command leaves no writes), M4b (an
 * invitation is consumed exactly once) and N2 (membership invitations only from adult members).
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fixedClock, type AuthorizedContext } from "@seats/shared";
import {
  acceptHouseholdLink,
  addHouseholdPerson,
  consumeInvitation,
  createInvitation,
  insertPerson,
  mayRequestFor,
  must,
  offerHouseholdLink,
  ok,
  refuse,
  runCommand,
  saveLanguages,
  updateFacts,
} from "../src/index.ts";
import { asActor, openHarness, ownerRows, seedHousehold, seedMember, type Harness } from "./harness.ts";

const clock = fixedClock("2026-10-08T15:00:00.000Z");
const ON = "2026-10-08";
let h: Harness;
let mom: AuthorizedContext;
let teen: AuthorizedContext;
let sibling = "";

before(async () => {
  h = await openHarness();
  mom = await seedMember(h, { givenName: "Marta", birthDate: "1980-01-01", sex: "female", phone: "+15550121001" });
  teen = await seedMember(h, { givenName: "Tiago", birthDate: "2011-01-01", sex: "male", phone: "+15550121002" });
  await seedHousehold(h, [mom.actorId, teen.actorId]);
  sibling = must(
    await asActor(h, mom, (tx) =>
      addHouseholdPerson(tx, mom, clock, { givenName: "Bia", birthDate: "2017-06-06", sex: "female", carSeatNeed: "needed", iAmParentOrGuardian: true }, ON),
    ),
  ).personId;
});

after(async () => {
  await h.close();
});

test("F13: a 15-year-old cannot change a sibling's facts or languages, request for them, add people, or form household links", async () => {
  const revision = (await ownerRows<{ revision: number }>(h, "SELECT revision FROM people_profile WHERE person_id = $1::uuid", [sibling]))[0]?.revision ?? 0;
  const facts = await asActor(h, teen, (tx) => updateFacts(tx, teen, clock, sibling, revision, { carSeatNeed: "none" }));
  assert.equal(facts.ok ? "" : facts.family, "forbidden");
  assert.deepEqual(await ownerRows(h, "SELECT car_seat_need FROM people_profile WHERE person_id = $1::uuid", [sibling]), [{ car_seat_need: "needed" }]);
  const languages = await asActor(h, teen, (tx) => saveLanguages(tx, teen, clock, sibling, { messageLanguage: "es", spoken: [] }));
  assert.equal(languages.ok, false);
  assert.equal(await asActor(h, teen, (tx) => mayRequestFor(tx, teen, sibling, ON)), false);
  assert.equal(await asActor(h, teen, (tx) => mayRequestFor(tx, teen, teen.actorId, ON)), true, "control: for himself");
  const added = await asActor(h, teen, (tx) => addHouseholdPerson(tx, teen, clock, { givenName: "Friend", birthDate: "2011-02-02", sex: "male", carSeatNeed: "none" }, ON));
  assert.equal(added.ok ? "" : added.reason, "adult");
  const offer = await asActor(h, teen, (tx) => offerHouseholdLink(tx, teen, clock, { startsOn: ON }));
  assert.equal(offer.ok ? "" : offer.reason, "adult");
  const loner = await seedMember(h, { givenName: "Leo", birthDate: "1979-01-01", sex: "male", phone: "+15550121003" });
  const adultOffer = must(await asActor(h, loner, (tx) => offerHouseholdLink(tx, loner, clock, { startsOn: ON })));
  const accept = await asActor(h, teen, (tx) => acceptHouseholdLink(tx, teen, clock, { token: adultOffer.token }));
  assert.equal(accept.ok ? "" : accept.reason, "adult");
  // Controls: the adult in the same household can do each of these.
  must(await asActor(h, mom, (tx) => updateFacts(tx, mom, clock, sibling, revision, { carSeatNeed: "none" })));
  assert.equal(await asActor(h, mom, (tx) => mayRequestFor(tx, mom, sibling, ON)), true);
});

test("F14: a command refused after its handler wrote leaves none of those writes, and stores only the refusal", async () => {
  const before = (await ownerRows<{ n: number }>(h, "SELECT count(*)::int AS n FROM people_profile"))[0]?.n;
  const envelope = { command_id: "bbbbbbbb-0000-4000-8000-000000000001", expected_version: 0, tenant_context: mom.tenantId, payload: { add: "half" } };
  const outcome = await asActor(h, mom, (tx) =>
    runCommand(tx, mom, envelope, clock, async () => {
      await insertPerson(tx, mom.tenantId, mom.actorId, clock, { givenName: "Half", birthDate: null, sex: "unspecified", carSeatNeed: "unknown", accountState: "record" });
      return refuse("missing_fact", "late", "Refused after writing.");
    }),
  );
  assert.equal(outcome.family, "missing_fact");
  assert.equal((await ownerRows<{ n: number }>(h, "SELECT count(*)::int AS n FROM people_profile"))[0]?.n, before, "no person or profile persisted");
  assert.equal((await ownerRows(h, "SELECT 1 FROM person WHERE display_name = 'Half'")).length, 0);
  assert.deepEqual(
    await ownerRows<{ family: string }>(h, "SELECT result->>'family' AS family FROM command_receipt WHERE command_id = $1::uuid", [envelope.command_id]),
    [{ family: "missing_fact" }],
  );
});

test("F14: 'add household person' refused at the parent tick leaves no person, place or phone", async () => {
  const counts = async () =>
    (
      await ownerRows<{ people: number; places: number; phones: number }>(
        h,
        "SELECT (SELECT count(*)::int FROM person) AS people, (SELECT count(*)::int FROM household_member) AS places, (SELECT count(*)::int FROM contact_point) AS phones",
      )
    )[0];
  const before = await counts();
  const version = (await ownerRows<{ version: number }>(h, "SELECT version FROM tenant_stream WHERE tenant_id = $1::uuid", [mom.tenantId]))[0]?.version ?? 0;
  const envelope = { command_id: "bbbbbbbb-0000-4000-8000-000000000002", expected_version: version, tenant_context: mom.tenantId, payload: { name: "Undated" } };
  const outcome = await asActor(h, mom, (tx) =>
    runCommand(tx, mom, envelope, clock, () =>
      addHouseholdPerson(tx, mom, clock, { givenName: "Undated", birthDate: null, sex: null, carSeatNeed: "not-sure", phone: "+15550121099", iAmParentOrGuardian: true }, ON),
    ),
  );
  assert.equal(outcome.family, "missing_fact");
  assert.deepEqual(await counts(), before);
  const okEnvelope = { ...envelope, command_id: "bbbbbbbb-0000-4000-8000-000000000003", payload: { name: "Dated" } };
  const fixed = await asActor(h, mom, (tx) =>
    runCommand(tx, mom, okEnvelope, clock, () =>
      addHouseholdPerson(tx, mom, clock, { givenName: "Dated", birthDate: "2016-01-01", sex: null, carSeatNeed: "not-sure", phone: "+15550121099", iAmParentOrGuardian: true }, ON),
    ),
  );
  assert.equal(fixed.family, "committed", "control: the corrected command creates exactly one person");
  assert.equal((await ownerRows(h, "SELECT 1 FROM people_profile WHERE given_name IN ('Undated', 'Dated')")).length, 1);
});

test("M4b: an invitation is consumed exactly once, even by two racing transactions", async () => {
  const link = must(await asActor(h, mom, (tx) => createInvitation(tx, mom, clock, "membership", null)));
  const race = await Promise.all([
    asActor(h, mom, async (tx) => {
      const consumed = await consumeInvitation(tx, clock, link.invitationId);
      await tx.query("SELECT pg_sleep(0.2)");
      return consumed;
    }),
    asActor(h, mom, (tx) => consumeInvitation(tx, clock, link.invitationId)),
  ]);
  assert.deepEqual(race.sort(), [false, true]);
  assert.equal(await asActor(h, mom, (tx) => consumeInvitation(tx, clock, link.invitationId)), false);
});

test("N2: only an adult member creates a membership invitation, and only that purpose through the general entry", async () => {
  const byTeen = await asActor(h, teen, (tx) => createInvitation(tx, teen, clock, "membership", null));
  assert.equal(byTeen.ok ? "" : byTeen.reason, "adult");
  const otherPurpose = await asActor(h, mom, (tx) => createInvitation(tx, mom, clock, "prepared-entry" as "membership", sibling as unknown as null));
  assert.equal(otherPurpose.ok ? "" : otherPurpose.reason, "purpose");
  assert.equal((await asActor(h, mom, (tx) => createInvitation(tx, mom, clock, "membership", null))).ok, true, "control");
  void ok;
});
