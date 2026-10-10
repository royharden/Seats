/**
 * Regression tests for the second review of WP-02 (RV0137 at e3c4b42), carried onto the integrated
 * foundation (ruling decisions.T2-009): F11 (the link step and the number-change phone are bound to the
 * transaction's own ward and person and to the caller's own verified phone; nothing names an owner) and
 * N2 (teen activation keeps the guardian's numbers until a number is proven, and checks 14-17 on the
 * ward's date at that moment). Real PostgreSQL.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTransactionContext } from "@seats/db";
import { addHouseholdPerson, inviteTeen, must } from "@seats/people";
import { OTHER_WARD, RIVERSIDE, anonymous, asActor, identityOf, openHarness, ownerRows, seedMember, signedInIdentity, type Harness } from "@seats/people/test-harness";
import { fixedClock, type AuthorizedContext } from "@seats/shared";
import { NUMBER_TAKEN, TEEN_AGE_ONLY, activate } from "../src/index.ts";

const clock = fixedClock("2026-10-08T15:00:00.000Z");
let h: Harness;
let parent: AuthorizedContext;
let attacker: AuthorizedContext;

const LINK = `SELECT seats_people_link_identity($1::uuid, $2::uuid, 'household-entered', NULL, '2026-10-08'::date, now())::text AS contact`;

before(async () => {
  h = await openHarness();
  parent = await seedMember(h, { givenName: "Vera", birthDate: "1980-01-01", sex: "female", phone: "+15550120001" });
  attacker = await seedMember(h, { givenName: "Axel", birthDate: "1980-01-01", sex: "male", phone: "+15550120002", tenantId: OTHER_WARD });
});

after(async () => {
  await h.close();
});

async function adultRecord(name: string, phone: string): Promise<string> {
  return must(
    await asActor(h, parent, (tx) => addHouseholdPerson(tx, parent, clock, { givenName: name, birthDate: "1990-01-01", sex: "female", carSeatNeed: "none", phone }, "2026-10-08")),
  ).personId;
}

test("F11 probe: the link step is bound to the transaction's ward and to the caller's own verified phone", async () => {
  const record = await adultRecord("Rosa", "+15550120030");
  const attackerIdentity = (await identityOf(h, attacker.actorId)) ?? { authUserId: "" };
  const rosaPhone = await signedInIdentity(h, "+15550120030");
  const run = (tenantId: string, authUserId: string) =>
    anonymous(h, async (tx) => {
      await setTransactionContext(tx, { tenantId, actorId: record, capabilities: [] });
      return (await tx.query<{ contact: string | null }>(LINK, [authUserId, record]))[0]?.contact ?? null;
    });
  assert.equal(await run(OTHER_WARD, rosaPhone.authUserId), null, "ward half: another ward's context finds no record");
  assert.equal(await run(RIVERSIDE, attackerIdentity.authUserId), null, "phone half: another identity's phone is not the record's");
  assert.equal((await ownerRows(h, "SELECT 1 FROM person_auth_link WHERE person_id = $1::uuid", [record])).length, 0);
  assert.ok(await run(RIVERSIDE, rosaPhone.authUserId), "control: her own phone in her ward links");
});

test("F11: the number-change phone is returned only for the identity linked to the transaction's own person; nothing names an owner", async () => {
  const victimIdentity = (await identityOf(h, parent.actorId)) ?? { authUserId: "" };
  const fromAttacker = await asActor(h, attacker, (tx) => tx.query<{ phone: string | null }>("SELECT seats_people_session_phone($1::uuid) AS phone", [victimIdentity.authUserId]));
  assert.deepEqual(fromAttacker, [{ phone: null }]);
  const sameWardOtherPerson = await anonymous(h, async (tx) => {
    await setTransactionContext(tx, { tenantId: RIVERSIDE, actorId: attacker.actorId, capabilities: [] });
    return tx.query<{ phone: string | null }>("SELECT seats_people_session_phone($1::uuid) AS phone", [victimIdentity.authUserId]);
  });
  assert.deepEqual(sameWardOtherPerson, [{ phone: null }]);
  const own = await asActor(h, parent, (tx) => tx.query<{ phone: string | null }>("SELECT seats_people_session_phone($1::uuid) AS phone", [victimIdentity.authUserId]));
  assert.deepEqual(own, [{ phone: "+15550120001" }], "control: her own identity in her own context");
});

test("N2: the guardian's number stays until activation; an 18th birthday on the ward's date refuses; activation then replaces it", async () => {
  const elena = await seedMember(h, { givenName: "Elena", birthDate: "1983-03-03", sex: "female", phone: "+15550120010" });
  const sofia = must(
    await asActor(h, elena, (tx) =>
      addHouseholdPerson(tx, elena, clock, { givenName: "Sofia", birthDate: "2008-10-20", sex: "female", carSeatNeed: "none", phone: "+15550120011", iAmParentOrGuardian: true }, "2026-10-08"),
    ),
  ).personId;
  const invite = must(await asActor(h, elena, (tx) => inviteTeen(tx, elena, clock, sofia)));
  const sofiaPhone = await signedInIdentity(h, "+15550120012");
  // 04:02 UTC is 00:02 on Tuesday 2026-10-20 in New York: Sofia turned 18 at the ward's midnight. Seven
  // minutes earlier (23:55 on the 19th there) she is 17. Only the ward's local date counts.
  const afterBirthday = fixedClock("2026-10-20T04:02:00.000Z");
  const late = await anonymous(h, (tx) => activate(tx, sofiaPhone, afterBirthday, { token: invite.token }));
  assert.equal(late.ok ? "" : late.message, TEEN_AGE_ONLY);
  const eve = fixedClock("2026-10-20T03:55:00.000Z");
  assert.deepEqual(
    await ownerRows(h, "SELECT value, state FROM contact_point WHERE person_id = $1::uuid ORDER BY value", [sofia]),
    [{ value: "+15550120011", state: "unverified" }],
    "the guardian-entered number is untouched by the refused attempt",
  );
  must(await anonymous(h, (tx) => activate(tx, sofiaPhone, eve, { token: invite.token })));
  assert.deepEqual(
    await ownerRows(h, "SELECT value, state FROM contact_point WHERE person_id = $1::uuid AND kind = 'phone' ORDER BY value, state", [sofia]),
    [
      { value: "+15550120011", state: "abandoned" },
      { value: "+15550120012", state: "verified" },
    ],
    "the guardian's number is set aside only once her own number is proven",
  );
});

test("N2: a phone that already signs in an account cannot activate a teen, and the refusal leaves nothing behind", async () => {
  const marta = await seedMember(h, { givenName: "Marta", birthDate: "1981-01-01", sex: "female", phone: "+15550120040" });
  const teo = must(
    await asActor(h, marta, (tx) =>
      addHouseholdPerson(tx, marta, clock, { givenName: "Teo", birthDate: "2011-01-01", sex: "male", carSeatNeed: "none", iAmParentOrGuardian: true }, "2026-10-08"),
    ),
  ).personId;
  const invite = must(await asActor(h, marta, (tx) => inviteTeen(tx, marta, clock, teo)));
  const martasPhone = (await identityOf(h, marta.actorId)) ?? { authUserId: "" };
  const refused = await anonymous(h, (tx) => activate(tx, martasPhone, clock, { token: invite.token }));
  assert.equal(refused.ok ? "" : refused.message, NUMBER_TAKEN);
  assert.deepEqual(await ownerRows(h, "SELECT 1 FROM contact_point WHERE person_id = $1::uuid", [teo]), [], "no pending number is left");
  assert.deepEqual(await ownerRows(h, "SELECT state FROM invitation WHERE invitation_id = $1::uuid", [invite.invitationId]), [{ state: "open" }]);
  const own = await signedInIdentity(h, "+15550120041");
  must(await anonymous(h, (tx) => activate(tx, own, clock, { token: invite.token })));
});
