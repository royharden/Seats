/**
 * Regression tests for review RV0137 of slice A (findings F1, F2, F9) and INT2 ruling
 * decisions.T2-005, on real PostgreSQL as seats_app. Each refusal has a control that succeeds.
 * Fixture date Thursday 2026-10-08; fictional Riverside and Lakeside wards.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { addHouseholdPerson, must } from "@seats/people";
import { OTHER_WARD, anonymous, asActor, openHarness, ownerRows, seedMember, type Harness } from "@seats/people/test-harness";
import { fixedClock, type AuthorizedContext } from "@seats/shared";
import { FakeVerifySink, NEUTRAL_SIGN_IN, requestSignInCode, verifySignIn, type Issued } from "../src/index.ts";

const clock = fixedClock("2026-10-08T15:00:00.000Z");
const THURSDAY = "2026-10-08";
const sink = new FakeVerifySink();

let h: Harness;
let parent: AuthorizedContext;
let lakeside: AuthorizedContext;

async function ask(value: string): Promise<Issued> {
  const issued = await anonymous(h, (tx) => requestSignInCode(tx, clock, { kind: "phone", value }));
  if (issued.delivery) await sink.deliver(issued.delivery);
  return issued;
}

async function addRecord(name: string, birthDate: string | null, phone: string): Promise<string> {
  return must(
    await asActor(h, parent, (tx) => addHouseholdPerson(tx, parent, clock, { givenName: name, birthDate, sex: "female", carSeatNeed: "none", phone }, THURSDAY)),
  ).personId;
}

before(async () => {
  h = await openHarness();
  parent = await seedMember(h, { givenName: "Paula", birthDate: "1980-01-01", sex: "female", phone: "+15550199001" });
  lakeside = await seedMember(h, { givenName: "Lars", birthDate: "1980-01-01", sex: "male", tenantId: OTHER_WARD });
});

after(async () => {
  await h.close();
});

test("F1 / T2-005 condition 1: a record under 18 (12, 13 or 15) is never claimed and gets no code at sign-in", async () => {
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
    const asked = await ask(phone);
    assert.equal(asked.message, NEUTRAL_SIGN_IN);
    assert.equal(sink.to(phone).length, 0, `${name}: no code sent`);
    const tried = await anonymous(h, (tx) => verifySignIn(tx, clock, { challengeId: asked.challengeId, code: "000000" }));
    assert.equal(tried.ok, false);
    const state = await ownerRows<{ account_state: string }>(h, "SELECT account_state FROM people_profile WHERE person_id = $1::uuid", [id]);
    assert.deepEqual(state, [{ account_state: "record" }]);
    assert.equal((await ownerRows(h, "SELECT 1 FROM membership WHERE person_id = $1::uuid", [id])).length, 0);
  }
});

test("F1 / T2-005 control: an adult record entered by a household member is claimable", async () => {
  const id = await addRecord("Grown", "1990-02-02", "+15550199020");
  const asked = await ask("+15550199020");
  assert.equal(sink.to("+15550199020").length, 1);
  const claimed = must(await anonymous(h, (tx) => verifySignIn(tx, clock, { challengeId: asked.challengeId, code: sink.lastCode("+15550199020") ?? "" })));
  assert.equal(claimed.personId, id);
  assert.equal(claimed.sessionToken, null, "condition 3: no membership is created, so no session");
  assert.equal((await ownerRows(h, "SELECT 1 FROM membership WHERE person_id = $1::uuid", [id])).length, 0);
  assert.equal((await ownerRows(h, "SELECT 1 FROM text_consent WHERE person_id = $1::uuid", [id])).length, 0, "condition 4: no consent");
});

test("F1 / T2-005 condition 2: no birth date, an adder outside the household, a recycled number or a texting-only number all block the claim", async () => {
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
  for (const [id, phone] of [
    [undated, "+15550199030"],
    [strangerAdded, "+15550199031"],
    [recycled, "+15550199032"],
    [shared, "+15550199033"],
  ] as const) {
    const asked = await ask(phone);
    assert.equal(asked.message, NEUTRAL_SIGN_IN);
    assert.equal(sink.to(phone).length, 0, phone);
    assert.deepEqual(await ownerRows(h, "SELECT account_state FROM people_profile WHERE person_id = $1::uuid", [id]), [{ account_state: "record" }]);
  }
});

test("F1 / T2-005 condition 3: a claimed person who already holds a membership signs in with it, unchanged", async () => {
  const id = await addRecord("Member", "1988-08-08", "+15550199040");
  await ownerRows(h, "INSERT INTO membership (tenant_id, person_id, capabilities) VALUES ($1::uuid, $2::uuid, ARRAY['member'])", [parent.tenantId, id]);
  const asked = await ask("+15550199040");
  const signedIn = must(await anonymous(h, (tx) => verifySignIn(tx, clock, { challengeId: asked.challengeId, code: sink.lastCode("+15550199040") ?? "" })));
  assert.ok(signedIn.sessionToken);
  assert.deepEqual(await ownerRows(h, "SELECT capabilities FROM membership WHERE person_id = $1::uuid", [id]), [{ capabilities: ["member"] }]);
});

test("F2: seats_app cannot write membership, sessions or people directly, from any ward", async () => {
  for (const sql of [
    ["UPDATE membership SET capabilities = ARRAY['member','bishop'] WHERE person_id = $1::uuid", [parent.actorId]],
    ["INSERT INTO membership (tenant_id, person_id, capabilities) VALUES ($1::uuid, $2::uuid, ARRAY['super-leader'])", [parent.tenantId, lakeside.actorId]],
    ["INSERT INTO auth_session (session_id, person_id, tenant_id, token_hash, expires_at) VALUES (gen_random_uuid(), $1::uuid, $2::uuid, 'x', now())", [parent.actorId, parent.tenantId]],
    ["DELETE FROM auth_session WHERE person_id = $1::uuid", [parent.actorId]],
    ["INSERT INTO person (person_id, display_name, created_at) VALUES (gen_random_uuid(), $1, now())", ["Forged"]],
  ] as const) {
    await assert.rejects(asActor(h, lakeside, (tx) => tx.query(sql[0], [...sql[1]])), /permission denied/, sql[0]);
  }
  const capabilities = await ownerRows(h, "SELECT capabilities FROM membership WHERE person_id = $1::uuid", [parent.actorId]);
  assert.deepEqual(capabilities, [{ capabilities: ["member"] }]);
  const control = await asActor(h, parent, (tx) => tx.query<{ capabilities: string[] }>("SELECT capabilities FROM membership WHERE person_id = $1::uuid", [parent.actorId]));
  assert.equal(control.length, 1, "control: reading membership is still allowed");
});

test("F2: the membership function grants nothing without a verified basis", async () => {
  const granted = await asActor(h, lakeside, (tx) =>
    tx.query<{ granted: boolean }>("SELECT seats_people_grant_membership($1::uuid, 'invitation', gen_random_uuid()) AS granted", [lakeside.actorId]),
  );
  assert.deepEqual(granted, [{ granted: false }]);
  const other = await asActor(h, lakeside, (tx) =>
    tx.query<{ granted: boolean }>("SELECT seats_people_grant_membership($1::uuid, 'sign-in', gen_random_uuid()) AS granted", [lakeside.actorId]),
  );
  assert.deepEqual(other, [{ granted: false }]);
});

test("F9: there is no free-standing sign-in ownership lookup for seats_app", async () => {
  await assert.rejects(anonymous(h, (tx) => tx.query("SELECT * FROM seats_auth_sign_in_owner('phone', '+15550199001')")), /does not exist/);
  await assert.rejects(anonymous(h, (tx) => tx.query("SELECT * FROM seats_auth_claimable('phone', '+15550199001', '2026-10-08')")), /permission denied/);
});
