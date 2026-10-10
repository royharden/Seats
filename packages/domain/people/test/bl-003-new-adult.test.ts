/**
 * WORKING DEFAULT `BL-003 new-adult control (unconfirmed)` (BL-003 annotation "the new adult"; INT2
 * answer I-D14-answer-002). Not a Roy decision. Fixture: Lucia added Sofia, who turns 18 on Tuesday
 * 2026-10-20, with the parent tick; her spouse record Omar was never a minor's. Real PostgreSQL.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fixedClock, type AuthorizedContext } from "@seats/shared";
import { addHouseholdPerson, mayRequestFor, must, newAdultControls, loadProfile, saveLanguages, updateFacts } from "../src/index.ts";
import { asActor, openHarness, ownerRows, seedMember, type Harness } from "./harness.ts";

const before18 = fixedClock("2026-10-19T15:00:00.000Z");
const after18 = fixedClock("2026-10-21T15:00:00.000Z");
let h: Harness;
let lucia: AuthorizedContext;
let sofia = "";
let omar = "";

before(async () => {
  h = await openHarness();
  lucia = await seedMember(h, { givenName: "Lucia", birthDate: "1975-02-02", sex: "female", phone: "+15550123001" });
  sofia = must(
    await asActor(h, lucia, (tx) =>
      addHouseholdPerson(tx, lucia, before18, { givenName: "Sofia", birthDate: "2008-10-20", sex: "female", carSeatNeed: "none", iAmParentOrGuardian: true }, "2026-10-08"),
    ),
  ).personId;
  omar = must(
    await asActor(h, lucia, (tx) =>
      addHouseholdPerson(tx, lucia, before18, { givenName: "Omar", birthDate: "1974-04-04", sex: "male", carSeatNeed: "none", phone: "+15550123002" }, "2026-10-08"),
    ),
  ).personId;
});

after(async () => {
  await h.close();
});

test("BL-003 new-adult (working default): before 18 the household adult manages the record (control)", async () => {
  must(await asActor(h, lucia, (tx) => updateFacts(tx, lucia, before18, sofia, 1, { carSeatNeed: "none" })));
  must(await asActor(h, lucia, (tx) => saveLanguages(tx, lucia, before18, sofia, { messageLanguage: "es", spoken: [] })));
});

test("BL-003 new-adult (working default): from the 18th birthday only Sofia, once she claims, changes her facts, languages and numbers", async () => {
  const facts = await asActor(h, lucia, (tx) => updateFacts(tx, lucia, after18, sofia, 0, { sex: null }));
  assert.equal(facts.ok ? "" : facts.family, "not_found");
  const languages = await asActor(h, lucia, (tx) => saveLanguages(tx, lucia, after18, sofia, { messageLanguage: "en", spoken: [] }));
  assert.equal(languages.ok, false);
  assert.deepEqual(await ownerRows(h, "SELECT message_language FROM people_profile WHERE person_id = $1::uuid", [sofia]), [{ message_language: "es" }]);
  const profile = await asActor(h, lucia, (tx) => loadProfile(tx, sofia));
  assert.equal(await asActor(h, lucia, (tx) => newAdultControls(tx, profile ?? (undefined as never), "2026-10-21")), true);
  assert.equal(await asActor(h, lucia, (tx) => mayRequestFor(tx, lucia, sofia, "2026-10-21")), true, "requests for her are unaffected");
  const sofiaActor = { tenantId: lucia.tenantId, actorId: sofia, capabilities: ["member"] };
  await ownerRows(h, "UPDATE people_profile SET account_state = 'claimed' WHERE person_id = $1::uuid", [sofia]);
  must(await asActor(h, sofiaActor, (tx) => saveLanguages(tx, sofiaActor, after18, sofia, { messageLanguage: "en", spoken: [] })));
});

test("BL-003 new-adult (working default): a spouse-entered adult record that was never a minor's is unaffected", async () => {
  must(await asActor(h, lucia, (tx) => updateFacts(tx, lucia, after18, omar, 1, { carSeatNeed: "none" })));
  const profile = await asActor(h, lucia, (tx) => loadProfile(tx, omar));
  assert.equal(await asActor(h, lucia, (tx) => newAdultControls(tx, profile ?? (undefined as never), "2026-10-21")), false);
});
