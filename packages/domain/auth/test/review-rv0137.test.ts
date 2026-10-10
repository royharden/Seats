/**
 * Regression tests for review RV0137 of slice A (F1, F2, F9), carried onto the integrated foundation:
 * INT2 ruling decisions.T2-009 item 2 (claim is an explicit link step after sign-in, replacing T2-005's
 * claim at sign-in). Real PostgreSQL as seats_app. Each refusal has a control that succeeds.
 * Fixture date Thursday 2026-10-08; fictional Riverside and Lakeside wards.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { addHouseholdPerson, must } from "@seats/people";
import { OTHER_WARD, anonymous, asActor, openHarness, ownerRows, seedMember, signedInIdentity, type Harness } from "@seats/people/test-harness";
import { fixedClock, type AuthorizedContext } from "@seats/shared";
import { NOT_CLAIMABLE, claimRecord, claimableRecords } from "../src/index.ts";

const clock = fixedClock("2026-10-08T15:00:00.000Z");
const THURSDAY = "2026-10-08";

let h: Harness;
let parent: AuthorizedContext;
let lakeside: AuthorizedContext;

async function addRecord(name: string, birthDate: string | null, phone: string): Promise<string> {
  return must(
    await asActor(h, parent, (tx) => addHouseholdPerson(tx, parent, clock, { givenName: name, birthDate, sex: "female", carSeatNeed: "none", phone }, THURSDAY)),
  ).personId;
}

async function tryClaim(personId: string, phone: string) {
  const identity = await signedInIdentity(h, phone);
  const offered = await anonymous(h, (tx) => claimableRecords(tx, identity, clock));
  const claimed = await anonymous(h, (tx) => claimRecord(tx, identity, clock, { tenantId: parent.tenantId, personId }));
  return { offered, claimed };
}

const stateOf = async (personId: string) => ownerRows<{ account_state: string }>(h, "SELECT account_state FROM people_profile WHERE person_id = $1::uuid", [personId]);
const linksOf = async (personId: string) => ownerRows(h, "SELECT 1 FROM person_auth_link WHERE person_id = $1::uuid", [personId]);

before(async () => {
  h = await openHarness();
  parent = await seedMember(h, { givenName: "Paula", birthDate: "1980-01-01", sex: "female", phone: "+15550199001" });
  lakeside = await seedMember(h, { givenName: "Lars", birthDate: "1980-01-01", sex: "male", tenantId: OTHER_WARD });
});

after(async () => {
  await h.close();
});

test("F1 / T2-009 adult condition: a record under 18 (12, 13 or 15) is never claimed, even signed in with its number", async () => {
  for (const [name, born, phone] of [
    ["Twelve", "2014-03-03", "+15550199012"],
    ["Thirteen", "2013-01-01", "+15550199013"],
    ["Fifteen", "2011-05-05", "+15550199015"],
  ] as const) {
    const id = await addRecord(name, born, phone);
    const stored = await ownerRows<{ sign_in: boolean }>(h, "SELECT sign_in FROM contact_point WHERE person_id = $1::uuid", [id]);
    assert.deepEqual(stored, [{ sign_in: false }], `${name}: the number is kept for texts only`);
    // Even data that marked the number as a sign-in number cannot make a minor claimable.
    await ownerRows(h, "UPDATE contact_point SET sign_in = true WHERE person_id = $1::uuid", [id]);
    const { offered, claimed } = await tryClaim(id, phone);
    assert.deepEqual(offered, []);
    assert.equal(claimed.ok ? "" : claimed.message, NOT_CLAIMABLE, name);
    assert.deepEqual(await stateOf(id), [{ account_state: "record" }]);
    assert.equal((await linksOf(id)).length, 0);
    assert.equal((await ownerRows(h, "SELECT 1 FROM membership WHERE person_id = $1::uuid", [id])).length, 0);
  }
});

test("F1 / T2-009 control: an adult record entered by a household member is claimed, with no membership and no consent", async () => {
  const id = await addRecord("Grown", "1990-02-02", "+15550199020");
  const { offered, claimed } = await tryClaim(id, "+15550199020");
  assert.deepEqual(offered, [{ tenantId: parent.tenantId, personId: id }]);
  assert.deepEqual(must(claimed), { tenantId: parent.tenantId, personId: id, member: false });
  assert.equal((await linksOf(id)).length, 1);
  assert.equal((await ownerRows(h, "SELECT 1 FROM membership WHERE person_id = $1::uuid", [id])).length, 0, "no membership is created");
  assert.equal((await ownerRows(h, "SELECT 1 FROM text_consent WHERE person_id = $1::uuid", [id])).length, 0, "no consent");
});

test("F1 / T2-009 other conditions: no birth date, an adder outside the household, a recycled number, a texting-only number or another phone all block the claim", async () => {
  const undated = await addRecord("Undated", null, "+15550199030");
  await ownerRows(h, "UPDATE contact_point SET sign_in = true WHERE person_id = $1::uuid", [undated]);
  const outsider = await seedMember(h, { givenName: "Olga", birthDate: "1970-01-01", sex: "female" });
  const strangerAdded = await addRecord("Adopted", "1991-01-01", "+15550199031");
  await ownerRows(h, "UPDATE contact_point SET added_by = $2::uuid WHERE person_id = $1::uuid", [strangerAdded, outsider.actorId]);
  const recycled = await addRecord("Recycled", "1992-01-01", "+15550199032");
  await ownerRows(
    h,
    `INSERT INTO contact_point (tenant_id, contact_id, person_id, kind, value, state, sign_in, added_by, created_at, retired_at)
     VALUES ($1::uuid, gen_random_uuid(), $2::uuid, 'phone', '+15550199032', 'retired', true, $2::uuid, '2026-09-01T00:00:00Z', '2026-09-02T00:00:00Z')`,
    [parent.tenantId, outsider.actorId],
  );
  const shared = await addRecord("Shared", "1993-01-01", "+15550199033");
  await ownerRows(
    h,
    `INSERT INTO contact_point (tenant_id, contact_id, person_id, kind, value, state, sign_in, added_by, created_at, verified_at)
     VALUES ($1::uuid, gen_random_uuid(), $2::uuid, 'phone', '+15550199033', 'verified', false, $2::uuid, '2026-09-01T00:00:00Z', '2026-09-01T00:00:00Z')`,
    [parent.tenantId, outsider.actorId],
  );
  const otherPhone = await addRecord("Elsewhere", "1994-01-01", "+15550199034");
  for (const [id, phone] of [
    [undated, "+15550199030"],
    [strangerAdded, "+15550199031"],
    [recycled, "+15550199032"],
    [shared, "+15550199033"],
    [otherPhone, "+15550199035"],
  ] as const) {
    const { offered, claimed } = await tryClaim(id, phone);
    assert.deepEqual(offered, [], phone);
    assert.equal(claimed.ok ? "" : claimed.message, NOT_CLAIMABLE, phone);
    assert.deepEqual(await stateOf(id), [{ account_state: "record" }]);
    assert.equal((await linksOf(id)).length, 0, phone);
  }
});

test("T2-009: an unverified phone claims nothing; an identity already linked claims no second person", async () => {
  const id = await addRecord("Pending", "1989-09-09", "+15550199050");
  const identity = await signedInIdentity(h, "+15550199050");
  await ownerRows(h, "UPDATE identity_user SET phone_number_verified = false WHERE id = $1::uuid", [identity.authUserId]);
  const unverified = await anonymous(h, (tx) => claimRecord(tx, identity, clock, { tenantId: parent.tenantId, personId: id }));
  assert.equal(unverified.ok, false);
  await ownerRows(h, "UPDATE identity_user SET phone_number_verified = true WHERE id = $1::uuid", [identity.authUserId]);
  must(await anonymous(h, (tx) => claimRecord(tx, identity, clock, { tenantId: parent.tenantId, personId: id })));
  const second = await addRecord("Second", "1989-10-10", "+15550199050");
  // Isolate the identity half: the first person's number is made unverified again, so only the
  // existing link can refuse.
  await ownerRows(h, "UPDATE contact_point SET state = 'unverified' WHERE person_id = $1::uuid", [id]);
  const again = await anonymous(h, (tx) => claimRecord(tx, identity, clock, { tenantId: parent.tenantId, personId: second }));
  assert.equal(again.ok ? "" : again.message, NOT_CLAIMABLE, "one identity, one person");
  assert.equal((await linksOf(second)).length, 0);
});

test("T2-009: a claim named in another ward's context finds nothing", async () => {
  const id = await addRecord("Wardbound", "1987-07-07", "+15550199060");
  const identity = await signedInIdentity(h, "+15550199060");
  const wrongWard = await anonymous(h, (tx) => claimRecord(tx, identity, clock, { tenantId: OTHER_WARD, personId: id }));
  assert.equal(wrongWard.ok ? "" : wrongWard.message, NOT_CLAIMABLE);
  assert.equal((await linksOf(id)).length, 0);
  must(await anonymous(h, (tx) => claimRecord(tx, identity, clock, { tenantId: parent.tenantId, personId: id })));
});

test("F2: seats_app cannot write membership, people or identity links directly, from any ward", async () => {
  for (const sql of [
    ["UPDATE membership SET capabilities = ARRAY['member','bishop'] WHERE person_id = $1::uuid", [parent.actorId]],
    ["INSERT INTO membership (tenant_id, person_id, capabilities) VALUES ($1::uuid, $2::uuid, ARRAY['super-leader'])", [parent.tenantId, lakeside.actorId]],
    ["INSERT INTO person (person_id, display_name, created_at) VALUES (gen_random_uuid(), $1, now())", ["Forged"]],
    ["INSERT INTO person_auth_link (person_id, auth_user_id, linked_at) SELECT $1::uuid, id, now() FROM identity_user LIMIT 1", [parent.actorId]],
    ["SELECT * FROM person_auth_link", []],
  ] as const) {
    await assert.rejects(asActor(h, lakeside, (tx) => tx.query(sql[0], [...sql[1]])), /permission denied/, sql[0]);
  }
  const capabilities = await ownerRows(h, "SELECT capabilities FROM membership WHERE person_id = $1::uuid", [parent.actorId]);
  assert.deepEqual(capabilities, [{ capabilities: ["member"] }]);
  const control = await asActor(h, parent, (tx) => tx.query<{ capabilities: string[] }>("SELECT capabilities FROM membership WHERE person_id = $1::uuid", [parent.actorId]));
  assert.equal(control.length, 1, "control: reading one's own ward's membership is still allowed");
});

test("F2: the membership function grants nothing without a verified basis, and claiming is never a basis", async () => {
  for (const basis of ["invitation", "sign-in", "household-entered"]) {
    const granted = await asActor(h, lakeside, (tx) =>
      tx.query<{ granted: boolean }>("SELECT seats_people_grant_membership($1::uuid, $2, gen_random_uuid()) AS granted", [lakeside.actorId, basis]),
    );
    assert.deepEqual(granted, [{ granted: false }], basis);
  }
});

test("F9: there is no free-standing sign-in ownership lookup for seats_app", async () => {
  for (const name of ["seats_auth_sign_in_owner", "seats_auth_claimable", "seats_auth_issue_sign_in"]) {
    await assert.rejects(anonymous(h, (tx) => tx.query(`SELECT * FROM ${name}('phone', '+15550199001')`)), /does not exist/, name);
  }
  const stranger = await signedInIdentity(h, "+15550199070");
  assert.deepEqual(await anonymous(h, (tx) => claimableRecords(tx, stranger, clock)), [], "the claim list is keyed to the caller's own verified phone");
});
