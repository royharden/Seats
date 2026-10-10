/**
 * BL-003 v1 domain contract checks (A1, A2, A4, A5, A6, G1 partly; A3 and G1's notices are in
 * @seats/consent) on real PostgreSQL as seats_app under RLS. Fixture: Mateo Salazar turned 14 on
 * Wednesday 2026-10-07; Elena Salazar his guardian; Daniela Reyes (15) and her father Marco; a
 * 13-year-old; Sofia Barros turns 18 on Tuesday 2026-10-20. Codes go to a mock delivery sink.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import {
  DRIVERS_18,
  UNUSABLE_LINK,
  addHouseholdPerson,
  detectDuplicates,
  driverEligibility,
  inviteTeen,
  isOwnChild,
  loadProfile,
  mayRequestFor,
  must,
  openInvitation,
  parentRecord,
  requestGate,
  revokeInvitation,
  saveLanguages,
  signInOptions,
  teenHome,
} from "@seats/people";
import { anonymous, asActor, openHarness, ownerRows, seedMember, type Harness } from "@seats/people/test-harness";
import { fixedClock, type AuthorizedContext } from "@seats/shared";
import { FakeVerifySink, TEEN_AGE_ONLY, completeActivation, startActivation } from "../src/index.ts";

const thursday = fixedClock("2026-10-08T15:00:00.000Z");
const THURSDAY = "2026-10-08";
const SUNDAY = "2026-10-11";
const sink = new FakeVerifySink();

let h: Harness;
let elena: AuthorizedContext;
let mateo = "";

before(async () => {
  h = await openHarness();
  elena = await seedMember(h, { givenName: "Elena", birthDate: "1983-03-03", sex: "female", phone: "+15550103001", messageLanguage: "es" });
  mateo = must(
    await asActor(h, elena, (tx) =>
      addHouseholdPerson(tx, elena, thursday, { givenName: "Mateo", birthDate: "2012-10-07", sex: "male", carSeatNeed: "none", iAmParentOrGuardian: true }, THURSDAY),
    ),
  ).personId;
});

after(async () => {
  await h.close();
});

test("BL-003.A1 the invited teen activates the existing person, gets no text before consent, and Elena keeps requests but not his settings", async () => {
  const invite = must(await asActor(h, elena, (tx) => inviteTeen(tx, elena, thursday, mateo)));
  const started = must(await anonymous(h, (tx) => startActivation(tx, thursday, { token: invite.token, phone: "+15550103002" })));
  if (started.delivery) await sink.deliver(started.delivery);
  assert.equal(sink.to("+15550103002").length, 1, "mock delivery of the code he asked for");
  const signedIn = must(
    await anonymous(h, (tx) => completeActivation(tx, thursday, { token: invite.token, challengeId: started.challengeId, code: sink.lastCode("+15550103002") ?? "" })),
  );
  assert.equal(signedIn.personId, mateo, "his account is the person Elena made, so history stays");
  assert.ok(signedIn.sessionToken);
  const people = await ownerRows<{ n: number }>(h, "SELECT count(*)::int AS n FROM people_profile WHERE given_name = 'Mateo'");
  assert.equal(people[0]?.n, 1);
  assert.equal((await ownerRows(h, "SELECT 1 FROM text_consent WHERE person_id = $1::uuid", [mateo])).length, 0);
  assert.equal((await ownerRows(h, "SELECT 1 FROM domain_outbox WHERE payload::text LIKE '%+15550103002%'")).length, 0, "texted nothing");
  const mateoActor = { tenantId: elena.tenantId, actorId: mateo, capabilities: ["member"] };
  must(await asActor(h, mateoActor, (tx) => saveLanguages(tx, mateoActor, thursday, mateo, { messageLanguage: "es", spoken: [] })));
  const byElena = await asActor(h, elena, (tx) => saveLanguages(tx, elena, thursday, mateo, { messageLanguage: "en", spoken: [] }));
  assert.equal(byElena.ok, false, "Elena does not hold his private settings");
  assert.equal((await asActor(h, elena, (tx) => loadProfile(tx, mateo)))?.messageLanguage, "es");
  assert.equal(await asActor(h, elena, (tx) => mayRequestFor(tx, elena, mateo, THURSDAY)), true, "she keeps household requests");
  assert.deepEqual(teenHome("2012-10-07", SUNDAY), {
    may: ["Request rides for yourself. Each ride is checked against the community's ride rules."],
    mayNot: ["Drive. Drivers must be 18 or older."],
  });
  const reopened = await anonymous(h, (tx) => openInvitation(tx, thursday, invite.token));
  assert.equal(reopened.ok ? "" : reopened.message, UNUSABLE_LINK, "the link is used up");
});

test("BL-003.A1 a link revoked before activation completes refuses neutrally and claims nothing", async () => {
  const sib = must(
    await asActor(h, elena, (tx) =>
      addHouseholdPerson(tx, elena, thursday, { givenName: "Lucas", birthDate: "2010-01-01", sex: "male", carSeatNeed: "none", iAmParentOrGuardian: true }, THURSDAY),
    ),
  ).personId;
  const invite = must(await asActor(h, elena, (tx) => inviteTeen(tx, elena, thursday, sib)));
  const started = must(await anonymous(h, (tx) => startActivation(tx, thursday, { token: invite.token, phone: "+15550103004" })));
  if (started.delivery) await sink.deliver(started.delivery);
  must(await asActor(h, elena, (tx) => revokeInvitation(tx, elena, thursday, invite.invitationId)));
  const done = await anonymous(h, (tx) => completeActivation(tx, thursday, { token: invite.token, challengeId: started.challengeId, code: sink.lastCode("+15550103004") ?? "" }));
  assert.equal(done.ok ? "" : done.message, UNUSABLE_LINK);
  assert.equal((await ownerRows<{ account_state: string }>(h, "SELECT account_state FROM people_profile WHERE person_id = $1::uuid", [sib]))[0]?.account_state, "record");
});

test("BL-003.A2 a teen with no linked guardian requests: accepted, not held, and offered a guardian invitation", async () => {
  const daniela = await seedMember(h, { givenName: "Daniela", birthDate: "2011-04-04", sex: "female", phone: "+15550103010" });
  const gate = await asActor(h, daniela, (tx) => requestGate(tx, daniela, [daniela.actorId], SUNDAY));
  assert.deepEqual(gate, { accepted: true, heldForLeader: false, offerGuardianInvitation: true });
});

test("BL-003.A4 refusals are truthful: drivers must be 18 or older, never a guardian-link condition", async () => {
  const refusal = await asActor(h, elena, (tx) => driverEligibility(tx, mateo, SUNDAY));
  assert.equal(refusal.ok, false);
  assert.equal(refusal.ok ? "" : refusal.message, DRIVERS_18);
  assert.doesNotMatch(refusal.ok ? "" : refusal.message, /guardian/i);
  assert.equal((await ownerRows(h, "SELECT 1 FROM role_choice WHERE person_id = $1::uuid AND driver", [mateo])).length, 0, "no driver role is created");
  assert.equal((await asActor(h, elena, (tx) => driverEligibility(tx, elena.actorId, SUNDAY))).ok, true, "control: an adult passes the age rule");
});

test("BL-003.A5 a teen who signs up first gets a link candidate with her father; nothing merges and nothing is texted", async () => {
  const marco = await seedMember(h, { givenName: "Marco", birthDate: "1978-05-05", sex: "male", phone: "+15550103020" });
  const record = must(
    await asActor(h, marco, (tx) =>
      addHouseholdPerson(tx, marco, thursday, { givenName: "Daniela", birthDate: "2011-06-06", sex: "female", carSeatNeed: "none", iAmParentOrGuardian: true }, THURSDAY),
    ),
  ).personId;
  const teen = await seedMember(h, { givenName: "Daniela", birthDate: "2011-06-06", sex: "female", phone: "+15550103021" });
  const links = await asActor(h, teen, (tx) => detectDuplicates(tx, teen.tenantId, thursday, teen.actorId, THURSDAY));
  assert.equal(links.length, 1);
  const notified = await ownerRows<{ person_id: string }>(h, "SELECT person_id::text FROM account_notice WHERE detail->>'link_id' = $1", [links[0]]);
  assert.deepEqual(notified.map((row) => row.person_id).sort(), [marco.actorId, teen.actorId].sort());
  assert.equal((await ownerRows<{ account_state: string }>(h, "SELECT account_state FROM people_profile WHERE person_id = $1::uuid", [record]))[0]?.account_state, "record");
  assert.equal((await ownerRows(h, "SELECT 1 FROM domain_outbox WHERE payload::text LIKE '%+15550103021%'")).length, 0);
  assert.equal((await ownerRows(h, "SELECT 1 FROM text_consent WHERE person_id = $1::uuid", [teen.actorId])).length, 0);
});

test("BL-003.A6 a 13-year-old sees the invite path and no login, and cannot activate", async () => {
  assert.deepEqual(signInOptions("2013-01-01", SUNDAY), { login: false, invite: true });
  assert.deepEqual(signInOptions("2012-10-07", SUNDAY), { login: true, invite: true }, "control: 14 gets a login");
  const young = must(
    await asActor(h, elena, (tx) =>
      addHouseholdPerson(tx, elena, thursday, { givenName: "Nina", birthDate: "2013-01-01", sex: "female", carSeatNeed: "none", iAmParentOrGuardian: true }, THURSDAY),
    ),
  ).personId;
  const invite = must(await asActor(h, elena, (tx) => inviteTeen(tx, elena, thursday, young)));
  const refused = await anonymous(h, (tx) => startActivation(tx, thursday, { token: invite.token, phone: "+15550103030" }));
  assert.equal(refused.ok ? "" : refused.message, TEEN_AGE_ONLY);
});

test("BL-003.G1 (WP-02 part) after the 18th birthday the guardian record has ended", async () => {
  const lucia = await seedMember(h, { givenName: "Lucia", birthDate: "1975-02-02", sex: "female", phone: "+15550103040" });
  const sofia = must(
    await asActor(h, lucia, (tx) =>
      addHouseholdPerson(tx, lucia, thursday, { givenName: "Sofia", birthDate: "2008-10-20", sex: "female", carSeatNeed: "none", iAmParentOrGuardian: true }, THURSDAY),
    ),
  ).personId;
  assert.equal(await asActor(h, lucia, (tx) => parentRecord(tx, lucia.actorId, sofia, "2026-10-19")), "recorded");
  assert.equal(await asActor(h, lucia, (tx) => parentRecord(tx, lucia.actorId, sofia, "2026-10-25")), "ended at 18");
  assert.equal(await asActor(h, lucia, (tx) => isOwnChild(tx, lucia.actorId, sofia, "2026-10-25")), false);
});
