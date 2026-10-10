/**
 * BL-004 v1 (and BL-002 A1 claim) domain contract checks on real PostgreSQL as seats_app under RLS.
 * Fixture: Thursday 2026-10-08. Helena Pinto has a verified phone and an email; Caio Pinto shares her
 * phone and signs in by email; Hector Vidal later holds her old number. Codes go to a mock delivery sink.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { addHouseholdPerson, must } from "@seats/people";
import { anonymous, asActor, openHarness, ownerRows, seedMember, type Harness } from "@seats/people/test-harness";
import { fixedClock, type AuthorizedContext } from "@seats/shared";
import {
  FakeVerifySink,
  NEUTRAL_SIGN_IN,
  abandonNumberChange,
  beginNumberChange,
  confirmNumberChange,
  personalLinkView,
  requestSignInCode,
  verifySignIn,
  type Issued,
} from "../src/index.ts";

const clock = fixedClock("2026-10-08T15:00:00.000Z");
const OLD = "+15550104001";
const NEW = "+15550104002";
const UNUSED = "+15550104099";

let h: Harness;
let helena: AuthorizedContext;
let caio: AuthorizedContext;
let preRetirement: { challengeId: string; code: string } | null = null;
const sink = new FakeVerifySink();

async function deliver(issued: Issued): Promise<void> {
  if (issued.delivery) await sink.deliver(issued.delivery);
}

async function signInCode(value: string, kind: "phone" | "email" = "phone"): Promise<Issued> {
  const issued = await anonymous(h, (tx) => requestSignInCode(tx, clock, { kind, value }));
  await deliver(issued);
  return issued;
}

before(async () => {
  h = await openHarness();
  helena = await seedMember(h, { givenName: "Helena", birthDate: "1979-02-11", sex: "female", phone: OLD, email: "helena@example.test" });
  caio = await seedMember(h, { givenName: "Caio", birthDate: "1977-08-30", sex: "male", email: "caio@example.test" });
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

test("BL-004 neutrality control: an account and an unknown number get the same reply; only the account gets a code", async () => {
  const known = await signInCode(OLD);
  const unknown = await signInCode(UNUSED);
  assert.equal(known.message, NEUTRAL_SIGN_IN);
  assert.equal(unknown.message, NEUTRAL_SIGN_IN);
  assert.equal(sink.to(OLD).length, 1, "control: a real account does receive a code");
  preRetirement = { challengeId: known.challengeId, code: sink.lastCode(OLD) ?? "" };
  assert.equal(sink.to(UNUSED).length, 0);
  const failed = await anonymous(h, (tx) => verifySignIn(tx, clock, { challengeId: unknown.challengeId, code: "000000" }));
  assert.equal(failed.ok, false);
});

test("BL-004.A2 a new number never verified leaves the old one in use", async () => {
  const issued = must(await asActor(h, helena, (tx) => beginNumberChange(tx, helena, clock, { phone: "+15550104003" })));
  await deliver(issued);
  await asActor(h, helena, (tx) => abandonNumberChange(tx, helena));
  const contacts = await ownerRows<{ value: string; state: string }>(
    h,
    "SELECT value, state FROM contact_point WHERE person_id = $1::uuid AND kind = 'phone' ORDER BY created_at",
    [helena.actorId],
  );
  assert.deepEqual(contacts, [
    { value: OLD, state: "verified" },
    { value: "+15550104003", state: "abandoned" },
  ]);
  const before = sink.to(OLD).length;
  await signInCode(OLD);
  assert.equal(sink.to(OLD).length, before + 1, "the old number still signs in");
});

test("BL-004.A1 a verified new number retires the old one, keeps the same person, tells other sessions and waits for consent", async () => {
  const issued = must(await asActor(h, helena, (tx) => beginNumberChange(tx, helena, clock, { phone: NEW })));
  await deliver(issued);
  assert.equal(sink.to(NEW).length, 1, "the code goes to the new number");
  const wrongCode = sink.lastCode(NEW) === "000000" ? "000001" : "000000";
  const wrong = await asActor(h, helena, (tx) => confirmNumberChange(tx, helena, clock, { challengeId: issued.challengeId, code: wrongCode }));
  assert.equal(wrong.ok, false);
  const done = must(await asActor(h, helena, (tx) => confirmNumberChange(tx, helena, clock, { challengeId: issued.challengeId, code: sink.lastCode(NEW) ?? "" })));
  assert.deepEqual(done, { signIn: true });
  const contacts = await ownerRows<{ value: string; state: string }>(
    h,
    "SELECT value, state FROM contact_point WHERE person_id = $1::uuid AND kind = 'phone' AND state IN ('verified', 'retired') ORDER BY value",
    [helena.actorId],
  );
  assert.deepEqual(contacts, [
    { value: OLD, state: "retired" },
    { value: NEW, state: "verified" },
  ]);
  const beforeOld = sink.to(OLD).length;
  const oldTry = await signInCode(OLD);
  assert.equal(oldTry.message, NEUTRAL_SIGN_IN);
  assert.equal(sink.to(OLD).length, beforeOld, "the old number no longer gets a sign-in code");
  const viaNew = await signInCode(NEW);
  const signedIn = must(await anonymous(h, (tx) => verifySignIn(tx, clock, { challengeId: viaNew.challengeId, code: sink.lastCode(NEW) ?? "" })));
  assert.equal(signedIn.personId, helena.actorId, "same person, so history stays");
  const notices = await ownerRows<{ kind: string }>(h, "SELECT kind FROM account_notice WHERE person_id = $1::uuid", [helena.actorId]);
  assert.deepEqual(notices, [{ kind: "number-changed" }]);
  const consentNew = await ownerRows(h, "SELECT 1 FROM text_consent WHERE person_id = $1::uuid AND phone = $2", [helena.actorId, NEW]);
  assert.equal(consentNew.length, 0, "consent does not carry to the new number");
});

test("BL-004.A3 a recycled number opens nothing of Helena's; as a member Hector reaches only his own account", async () => {
  const before = sink.to(OLD).length;
  const asked = await signInCode(OLD);
  assert.equal(asked.message, NEUTRAL_SIGN_IN);
  assert.equal(sink.to(OLD).length, before, "no code: nothing can open Helena's account");
  for (const guess of ["000000", "123456"]) {
    const result = await anonymous(h, (tx) => verifySignIn(tx, clock, { challengeId: asked.challengeId, code: guess }));
    assert.equal(result.ok, false);
  }
  // A code Helena was sent before the change is still unexpired, but cannot open her retired number.
  const stale = await anonymous(h, (tx) => verifySignIn(tx, clock, preRetirement ?? { challengeId: "", code: "" }));
  assert.equal(stale.ok, false);
  const hector = await seedMember(h, { givenName: "Hector", birthDate: "1990-04-04", sex: "male", phone: OLD });
  const mine = await signInCode(OLD);
  const signedIn = must(await anonymous(h, (tx) => verifySignIn(tx, clock, { challengeId: mine.challengeId, code: sink.lastCode(OLD) ?? "" })));
  assert.equal(signedIn.personId, hector.actorId);
  assert.notEqual(signedIn.personId, helena.actorId);
});

test("BL-004.A4 a shared phone stays two people: one signs in by it, the other by email", async () => {
  const issued = must(await asActor(h, caio, (tx) => beginNumberChange(tx, caio, clock, { phone: NEW })));
  await deliver(issued);
  const kept = must(await asActor(h, caio, (tx) => confirmNumberChange(tx, caio, clock, { challengeId: issued.challengeId, code: sink.lastCode(NEW) ?? "" })));
  assert.deepEqual(kept, { signIn: false }, "Caio's copy of the shared number is for texts only");
  const byPhone = await signInCode(NEW);
  const phoneUser = must(await anonymous(h, (tx) => verifySignIn(tx, clock, { challengeId: byPhone.challengeId, code: sink.lastCode(NEW) ?? "" })));
  assert.equal(phoneUser.personId, helena.actorId);
  const byEmail = await signInCode("caio@example.test", "email");
  const emailUser = must(
    await anonymous(h, (tx) => verifySignIn(tx, clock, { challengeId: byEmail.challengeId, code: sink.lastCode("caio@example.test") ?? "" })),
  );
  assert.equal(emailUser.personId, caio.actorId);
  const people = await ownerRows<{ n: number }>(h, "SELECT count(*)::int AS n FROM people_profile WHERE person_id = ANY($1::uuid[])", [[helena.actorId, caio.actorId]]);
  assert.equal(people[0]?.n, 2);
});

test("BL-004.G1 (domain part) a link opened under another account offers a neutral switch and no name, address or phone", () => {
  const view = personalLinkView(caio.actorId, helena.actorId);
  assert.deepEqual(view, { established: false, name: null, address: null, phone: null, message: "Sign in or switch account to continue." });
  assert.equal(personalLinkView(helena.actorId, helena.actorId).established, true);
});

test("BL-002.A1 an adult spouse added with her phone claims that same person by code, with no duplicate, no consent and no membership", async () => {
  const rafael = await seedMember(h, { givenName: "Rafael", birthDate: "1984-01-20", sex: "male", phone: "+15550102001" });
  const carlaPhone = "+15550102002";
  const added = must(
    await asActor(h, rafael, (tx) =>
      addHouseholdPerson(tx, rafael, clock, { givenName: "Carla", birthDate: "1986-03-03", sex: "female", carSeatNeed: "none", phone: carlaPhone }, "2026-10-08"),
    ),
  );
  const asked = await signInCode(carlaPhone);
  assert.equal(sink.to(carlaPhone).length, 1);
  const claimed = must(await anonymous(h, (tx) => verifySignIn(tx, clock, { challengeId: asked.challengeId, code: sink.lastCode(carlaPhone) ?? "" })));
  assert.equal(claimed.personId, added.personId, "her account is the person Rafael created");
  assert.equal(claimed.claimed, true);
  assert.equal(claimed.sessionToken, null, "sign-in never creates a membership, so no session (decisions.T2-005)");
  assert.equal((await ownerRows(h, "SELECT 1 FROM membership WHERE person_id = $1::uuid", [added.personId])).length, 0);
  const carlas = await ownerRows<{ n: number }>(h, "SELECT count(*)::int AS n FROM people_profile WHERE given_name = 'Carla'");
  assert.equal(carlas[0]?.n, 1, "no duplicate person");
  const consent = await ownerRows(h, "SELECT 1 FROM text_consent WHERE person_id = $1::uuid", [added.personId]);
  assert.equal(consent.length, 0, "she gets no ride text until she consents");
  const outbox = await ownerRows(h, "SELECT 1 FROM domain_outbox WHERE payload::text LIKE $1", [`%${carlaPhone}%`]);
  assert.equal(outbox.length, 0);
});
