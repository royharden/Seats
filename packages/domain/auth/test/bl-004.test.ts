/**
 * BL-004 v1 (and BL-002 A1 claim) domain contract checks on the integrated foundation (ruling
 * decisions.T2-009), on real PostgreSQL as seats_app under RLS. Fixture: Thursday 2026-10-08. Helena
 * Pinto has a verified phone; Caio Pinto shares a household number; Hector Vidal later holds her old
 * number. "Signed in" is the foundation's verified identity (a fixture here; the API tests use the real
 * phone-code flow). A Better Auth number update is simulated by changing the identity's verified phone.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { authorizeActor } from "@seats/db";
import { addHouseholdPerson, must } from "@seats/people";
import { anonymous, asActor, identityOf, openHarness, ownerRows, seedMember, signedInIdentity, type Harness } from "@seats/people/test-harness";
import { fixedClock, type AuthorizedContext } from "@seats/shared";
import { NOT_CLAIMABLE, SAME_NUMBER, SIGN_IN_FIRST, claimRecord, claimableRecords, confirmNumberChange, personalLinkView, type SessionIdentity } from "../src/index.ts";

const clock = fixedClock("2026-10-08T15:00:00.000Z");
const OLD = "+15550104001";
const NEW = "+15550104002";
const UNUSED = "+15550104099";

let h: Harness;
let helena: AuthorizedContext;
let helenaIdentity: SessionIdentity;

async function provePhone(identity: SessionIdentity, phone: string, verified = true): Promise<void> {
  await ownerRows(h, "UPDATE identity_user SET phone_number = $2, phone_number_verified = $3 WHERE id = $1::uuid", [identity.authUserId, phone, verified]);
}

before(async () => {
  h = await openHarness();
  helena = await seedMember(h, { givenName: "Helena", birthDate: "1979-02-11", sex: "female", phone: OLD, email: "helena@example.test" });
  helenaIdentity = (await identityOf(h, helena.actorId)) ?? { authUserId: "" };
  await ownerRows(
    h,
    `INSERT INTO text_consent (tenant_id, person_id, phone, state, route, recorded_by, recorded_at)
     VALUES ($1::uuid, $2::uuid, $3, 'given', 'web', $2::uuid, '2026-10-01T12:00:00Z')`,
    [helena.tenantId, helena.actorId, OLD],
  );
});

after(async () => {
  await h.close();
});

test("BL-004 neutrality (WP-02 part): a phone with no record and a phone whose record is someone else's get the same answer", async () => {
  const stranger = await signedInIdentity(h, UNUSED);
  assert.deepEqual(await anonymous(h, (tx) => claimableRecords(tx, stranger, clock)), []);
  const notHers = await anonymous(h, (tx) => claimRecord(tx, stranger, clock, { tenantId: helena.tenantId, personId: helena.actorId }));
  const nobody = await anonymous(h, (tx) => claimRecord(tx, stranger, clock, { tenantId: helena.tenantId, personId: "00000000-0000-4000-8000-0000000000aa" }));
  assert.deepEqual(notHers, nobody);
  assert.equal(notHers.ok ? "" : notHers.message, NOT_CLAIMABLE);
  assert.equal(await anonymous(h, (tx) => authorizeActor(tx, stranger.authUserId, helena.tenantId)), null, "a fresh sign-in has no ward authority");
});

test("BL-004.A2 until the new number is verified nothing changes: an unverified or unchanged phone is refused", async () => {
  const before = await ownerRows(h, "SELECT value, state FROM contact_point WHERE person_id = $1::uuid ORDER BY value", [helena.actorId]);
  const same = await asActor(h, helena, (tx) => confirmNumberChange(tx, helena, helenaIdentity, clock));
  assert.equal(same.ok ? "" : same.message, SAME_NUMBER);
  await provePhone(helenaIdentity, "+15550104003", false);
  const unproven = await asActor(h, helena, (tx) => confirmNumberChange(tx, helena, helenaIdentity, clock));
  assert.equal(unproven.ok ? "" : unproven.message, SIGN_IN_FIRST);
  await provePhone(helenaIdentity, OLD);
  assert.deepEqual(await ownerRows(h, "SELECT value, state FROM contact_point WHERE person_id = $1::uuid ORDER BY value", [helena.actorId]), before);
});

test("BL-004.A1 a verified new number retires the old one, keeps the same person, tells other sessions and waits for consent", async () => {
  await provePhone(helenaIdentity, NEW);
  const done = must(await asActor(h, helena, (tx) => confirmNumberChange(tx, helena, helenaIdentity, clock)));
  assert.deepEqual(done, { phone: NEW });
  const contacts = await ownerRows<{ value: string; state: string }>(
    h,
    "SELECT value, state FROM contact_point WHERE person_id = $1::uuid AND kind = 'phone' AND state IN ('verified', 'retired') ORDER BY value",
    [helena.actorId],
  );
  assert.deepEqual(contacts, [
    { value: OLD, state: "retired" },
    { value: NEW, state: "verified" },
  ]);
  const signedIn = await anonymous(h, (tx) => authorizeActor(tx, helenaIdentity.authUserId, helena.tenantId));
  assert.equal(signedIn?.actorId, helena.actorId, "same person, so history stays");
  const notices = await ownerRows<{ kind: string }>(h, "SELECT kind FROM account_notice WHERE person_id = $1::uuid", [helena.actorId]);
  assert.deepEqual(notices, [{ kind: "number-changed" }]);
  const consentNew = await ownerRows(h, "SELECT 1 FROM text_consent WHERE person_id = $1::uuid AND phone = $2", [helena.actorId, NEW]);
  assert.equal(consentNew.length, 0, "consent does not carry to the new number");
});

test("BL-004.A1 probe: another member's identity, even one holding a verified new number, cannot change Helena's number", async () => {
  const other = await seedMember(h, { givenName: "Otto", birthDate: "1970-01-01", sex: "male", phone: "+15550104010" });
  const ottoIdentity = (await identityOf(h, other.actorId)) ?? { authUserId: "" };
  const refused = await asActor(h, helena, (tx) => confirmNumberChange(tx, helena, ottoIdentity, clock));
  assert.equal(refused.ok ? "" : refused.message, SIGN_IN_FIRST);
  assert.equal((await ownerRows(h, "SELECT 1 FROM contact_point WHERE person_id = $1::uuid AND value = '+15550104010'", [helena.actorId])).length, 0);
});

test("BL-004.A3 a recycled number opens nothing of Helena's; as a member Hector reaches only his own account", async () => {
  const newHolder = await signedInIdentity(h, OLD);
  assert.notEqual(newHolder.authUserId, helenaIdentity.authUserId);
  assert.equal(await anonymous(h, (tx) => authorizeActor(tx, newHolder.authUserId, helena.tenantId)), null, "nothing can open Helena's account");
  assert.deepEqual(await anonymous(h, (tx) => claimableRecords(tx, newHolder, clock)), []);
  await ownerRows(h, "DELETE FROM identity_user WHERE id = $1::uuid", [newHolder.authUserId]);
  const hector = await seedMember(h, { givenName: "Hector", birthDate: "1990-04-04", sex: "male", phone: OLD });
  const hectorIdentity = (await identityOf(h, hector.actorId)) ?? { authUserId: "" };
  const signedIn = await anonymous(h, (tx) => authorizeActor(tx, hectorIdentity.authUserId, hector.tenantId));
  assert.equal(signedIn?.actorId, hector.actorId);
  assert.notEqual(signedIn?.actorId, helena.actorId);
});

test("BL-004.A4 (WP-02 part) a phone that signs in one person never becomes a second person's sign-in", async () => {
  const rafa = await seedMember(h, { givenName: "Rafa", birthDate: "1975-01-01", sex: "male", phone: "+15550104020" });
  const caio = must(
    await asActor(h, rafa, (tx) =>
      addHouseholdPerson(tx, rafa, clock, { givenName: "Caio", birthDate: "1977-08-30", sex: "male", carSeatNeed: "none", phone: NEW }, "2026-10-08"),
    ),
  ).personId;
  const phoneHolder = (await identityOf(h, helena.actorId)) ?? { authUserId: "" };
  assert.deepEqual(await anonymous(h, (tx) => claimableRecords(tx, phoneHolder, clock)), []);
  const refused = await anonymous(h, (tx) => claimRecord(tx, phoneHolder, clock, { tenantId: rafa.tenantId, personId: caio }));
  assert.equal(refused.ok ? "" : refused.message, NOT_CLAIMABLE);
  const people = await ownerRows<{ n: number }>(h, "SELECT count(*)::int AS n FROM people_profile WHERE person_id = ANY($1::uuid[])", [[helena.actorId, caio]]);
  assert.equal(people[0]?.n, 2, "two people");
  assert.deepEqual(await ownerRows(h, "SELECT account_state FROM people_profile WHERE person_id = $1::uuid", [caio]), [{ account_state: "record" }]);
});

test("BL-004.G1 (domain part) a link opened under another account offers a neutral switch and no name, address or phone", () => {
  const view = personalLinkView("00000000-0000-4000-8000-0000000000bb", helena.actorId);
  assert.deepEqual(view, { established: false, name: null, address: null, phone: null, message: "Sign in or switch account to continue." });
  assert.equal(personalLinkView(helena.actorId, helena.actorId).established, true);
});

test("BL-002.A1 an adult spouse added with her phone signs in and claims that same person, with no duplicate, no consent and no membership", async () => {
  const rafael = await seedMember(h, { givenName: "Rafael", birthDate: "1984-01-20", sex: "male", phone: "+15550102001" });
  const carlaPhone = "+15550102002";
  const added = must(
    await asActor(h, rafael, (tx) =>
      addHouseholdPerson(tx, rafael, clock, { givenName: "Carla", birthDate: "1986-03-03", sex: "female", carSeatNeed: "none", phone: carlaPhone }, "2026-10-08"),
    ),
  );
  const carla = await signedInIdentity(h, carlaPhone);
  const offered = await anonymous(h, (tx) => claimableRecords(tx, carla, clock));
  assert.deepEqual(offered, [{ tenantId: rafael.tenantId, personId: added.personId }]);
  const claimed = must(await anonymous(h, (tx) => claimRecord(tx, carla, clock, offered[0] ?? { tenantId: "", personId: "" })));
  assert.deepEqual(claimed, { tenantId: rafael.tenantId, personId: added.personId, member: false });
  assert.deepEqual(await ownerRows(h, "SELECT auth_user_id::text AS id FROM person_auth_link WHERE person_id = $1::uuid", [added.personId]), [{ id: carla.authUserId }]);
  assert.equal((await ownerRows(h, "SELECT 1 FROM membership WHERE person_id = $1::uuid", [added.personId])).length, 0, "claiming never creates a membership");
  assert.equal(await anonymous(h, (tx) => authorizeActor(tx, carla.authUserId, rafael.tenantId)), null, "so she has no ward authority yet");
  const carlas = await ownerRows<{ n: number }>(h, "SELECT count(*)::int AS n FROM people_profile WHERE given_name = 'Carla'");
  assert.equal(carlas[0]?.n, 1, "no duplicate person");
  assert.equal((await ownerRows(h, "SELECT 1 FROM text_consent WHERE person_id = $1::uuid", [added.personId])).length, 0, "no ride text until she consents");
  assert.equal((await ownerRows(h, "SELECT 1 FROM domain_outbox WHERE payload::text LIKE $1", [`%${carlaPhone}%`])).length, 0);
  const again = await anonymous(h, (tx) => claimRecord(tx, carla, clock, { tenantId: rafael.tenantId, personId: added.personId }));
  assert.equal(again.ok, false, "a claimed record is not claimed twice");
});
