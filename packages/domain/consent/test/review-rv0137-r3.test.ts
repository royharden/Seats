/**
 * Regression tests for the third review of WP-02 (RV0137 at e6f3d8d), slice C: F16 (join-code attempts
 * limited per contact and origin, wrong codes counted, one source cannot block another), F17 (no-phone
 * membership only for an adult who asked and has no phone), F18 (super-leader decision enforced in the
 * database rule) and N5 (carried onto ruling decisions.T2-009: a refused join leaves no pending number that
 * a later sign-in could prove). Real PostgreSQL.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { NUMBER_TAKEN, joinFromInvitation } from "@seats/auth";
import {
  JOIN_LIMIT_PER_CONTACT,
  JOIN_LIMIT_PER_ORIGIN,
  WAITING_FOR_APPROVAL,
  addHouseholdPerson,
  createInvitation,
  decideJoinRequest,
  must,
  pendingJoinRequests,
  recordNoPhoneArrangement,
  requestNoPhoneEntry,
  setJoinCode,
  submitJoinCode,
} from "@seats/people";
import { anonymous, asActor, identityOf, openHarness, ownerRows, seedMember, signedInIdentity, type Harness } from "@seats/people/test-harness";
import { fixedClock, type AuthorizedContext } from "@seats/shared";

const clock = fixedClock("2026-10-08T15:00:00.000Z");
let h: Harness;
let sam: AuthorizedContext;
let nolan: AuthorizedContext;
let parent: AuthorizedContext;

const submit = (code: string, phone: string, origin: string, name = "Applicant") =>
  anonymous(h, (tx) => submitJoinCode(tx, clock, { code, givenName: name, birthDate: "1990-01-01", phone, origin }));

before(async () => {
  h = await openHarness();
  sam = await seedMember(h, { givenName: "Sam", birthDate: "1970-07-07", sex: "male", capabilities: ["member", "super-leader"] });
  nolan = await seedMember(h, { givenName: "Nolan", birthDate: "1968-08-08", sex: "female", capabilities: ["member", "enrollment-coordinator"] });
  parent = await seedMember(h, { givenName: "Paula", birthDate: "1980-01-01", sex: "female", phone: "+15550124001" });
  must(await asActor(h, sam, (tx) => setJoinCode(tx, sam, clock, "RIVERSIDE-2026")));
});

after(async () => {
  await h.close();
});

test("F16: wrong codes cost attempts; after the contact's allowance even the right code is refused; another source is unaffected", async () => {
  const outcomes: string[] = [];
  for (let n = 0; n < JOIN_LIMIT_PER_CONTACT; n += 1) {
    const guess = await submit(`WRONG-${n}`, "+15550124100", "192.0.2.1");
    outcomes.push(guess.ok ? "waiting" : guess.reason);
  }
  assert.deepEqual(outcomes, Array(JOIN_LIMIT_PER_CONTACT).fill("code"));
  const right = await submit("RIVERSIDE-2026", "+15550124100", "192.0.2.1");
  assert.equal(right.ok ? "" : right.reason, "rate", "guessing is bounded: the allowance is spent");
  const other = await submit("RIVERSIDE-2026", "+15550124101", "192.0.2.2", "Other");
  assert.equal(other.ok ? other.value.message : other.reason, WAITING_FOR_APPROVAL, "another contact and origin still get through");
  const attempts = await ownerRows<{ n: number }>(h, "SELECT count(*)::int AS n FROM join_attempt");
  assert.equal(attempts[0]?.n, JOIN_LIMIT_PER_CONTACT + 2, "every attempt is recorded, wrong ones included");
  assert.equal((await ownerRows(h, "SELECT 1 FROM join_attempt WHERE contact_key LIKE '+%'")).length, 0, "no raw phone number is stored");
});

test("F16: one origin cycling phone numbers is limited by origin, and cannot use up the ward for others", async () => {
  const outcomes: string[] = [];
  for (let n = 0; n < JOIN_LIMIT_PER_ORIGIN + 3; n += 1) {
    const result = await submit("RIVERSIDE-2026", `+1555012420${n}`, "192.0.2.50", `Cycler${n}`);
    outcomes.push(result.ok ? "waiting" : result.reason);
  }
  assert.equal(outcomes.filter((outcome) => outcome === "waiting").length, JOIN_LIMIT_PER_ORIGIN);
  assert.equal(outcomes.filter((outcome) => outcome === "rate").length, 3);
  const genuine = await submit("RIVERSIDE-2026", "+15550124299", "192.0.2.99", "Genuine");
  assert.equal(genuine.ok ? genuine.value.message : genuine.reason, WAITING_FOR_APPROVAL);
});

test("F16: two simultaneous attempts from one contact at its last allowance cannot both pass", async () => {
  for (let n = 0; n < JOIN_LIMIT_PER_CONTACT - 1; n += 1) await submit("WRONG", "+15550124300", `192.0.2.${100 + n}`);
  const race = await Promise.all([
    submit("RIVERSIDE-2026", "+15550124300", "192.0.2.150", "RaceA"),
    submit("RIVERSIDE-2026", "+15550124300", "192.0.2.151", "RaceB"),
  ]);
  assert.deepEqual(race.map((result) => (result.ok ? "waiting" : result.reason)).sort(), ["rate", "waiting"]);
});

test("F17: the coordinator cannot make a member of a child's record or of an adult with a phone who never asked; both stay non-members", async () => {
  const child = must(
    await asActor(h, parent, (tx) =>
      addHouseholdPerson(tx, parent, clock, { givenName: "Kid", birthDate: "2015-01-01", sex: "male", carSeatNeed: "none", iAmParentOrGuardian: true }, "2026-10-08"),
    ),
  ).personId;
  const adultWithPhone = must(
    await asActor(h, parent, (tx) =>
      addHouseholdPerson(tx, parent, clock, { givenName: "Ada", birthDate: "1981-01-01", sex: "female", carSeatNeed: "none", phone: "+15550124400" }, "2026-10-08"),
    ),
  ).personId;
  for (const personId of [child, adultWithPhone]) {
    const refused = await asActor(h, nolan, (tx) =>
      recordNoPhoneArrangement(tx, nolan, clock, { personId, legs: "both", namedContact: "Someone", contactMethod: "In person", startsOn: "2026-10-11" }),
    );
    assert.equal(refused.ok ? "" : refused.reason, "no-request");
    assert.equal((await ownerRows(h, "SELECT 1 FROM membership WHERE person_id = $1::uuid", [personId])).length, 0);
  }
  // Even with a no-phone entry on file, a phone on the record or an under-18 birth date still refuses.
  await ownerRows(
    h,
    `INSERT INTO enrollment_entry (tenant_id, entry_id, subject_person_id, preparer_id, kind, state, created_at)
     VALUES ($1::uuid, gen_random_uuid(), $2::uuid, $3::uuid, 'no-phone', 'pending', now()),
            ($1::uuid, gen_random_uuid(), $4::uuid, $3::uuid, 'no-phone', 'pending', now())`,
    [parent.tenantId, adultWithPhone, parent.actorId, child],
  );
  const withPhone = await asActor(h, nolan, (tx) =>
    recordNoPhoneArrangement(tx, nolan, clock, { personId: adultWithPhone, legs: "both", namedContact: "X", contactMethod: "Y", startsOn: "2026-10-11" }),
  );
  assert.equal(withPhone.ok ? "" : withPhone.reason, "has-phone");
  const minor = await asActor(h, nolan, (tx) => recordNoPhoneArrangement(tx, nolan, clock, { personId: child, legs: "both", namedContact: "X", contactMethod: "Y", startsOn: "2026-10-11" }));
  assert.equal(minor.ok ? "" : minor.reason, "minor");
  // Control: a person who asked through the link, with no phone, is recorded.
  const link = must(await asActor(h, parent, (tx) => createInvitation(tx, parent, clock, "membership", null)));
  must(await anonymous(h, (tx) => requestNoPhoneEntry(tx, clock, { token: link.token, givenName: "Dorothy" })));
  const dorothy = (await ownerRows<{ person_id: string }>(h, "SELECT person_id::text FROM people_profile WHERE given_name = 'Dorothy'"))[0]?.person_id ?? "";
  must(await asActor(h, nolan, (tx) => recordNoPhoneArrangement(tx, nolan, clock, { personId: dorothy, legs: "both", namedContact: "Tom", contactMethod: "Tom phones", startsOn: "2026-10-11" })));
  assert.equal((await ownerRows(h, "SELECT 1 FROM membership WHERE person_id = $1::uuid", [dorothy])).length, 1);
});

test("F17 (database rule): a 'no-phone' basis without a recorded no-phone entry grants nothing", async () => {
  const ada = (await ownerRows<{ person_id: string }>(h, "SELECT person_id::text FROM people_profile WHERE given_name = 'Ada'"))[0]?.person_id ?? "";
  const arrangement = (await ownerRows<{ id: string }>(
    h,
    `INSERT INTO no_phone_arrangement (tenant_id, arrangement_id, person_id, recorded_by, legs, named_contact, contact_method, agreement, starts_on, created_at)
     VALUES ($1::uuid, gen_random_uuid(), $2::uuid, $3::uuid, 'both', 'X', 'Y', 'spoken-recorded', '2026-10-11', now()) RETURNING arrangement_id::text AS id`,
    [nolan.tenantId, ada, nolan.actorId],
  ))[0]?.id;
  const granted = await asActor(h, nolan, (tx) =>
    tx.query<{ granted: boolean }>("SELECT seats_people_grant_membership($1::uuid, 'no-phone', $2::uuid) AS granted", [ada, arrangement]),
  );
  assert.deepEqual(granted, [{ granted: false }]);
});

test("F18: bishop, clerk and coordinator are refused at join-request approval; the database rule requires a super-leader decider", async () => {
  const bishop = await seedMember(h, { givenName: "Bishop", birthDate: "1960-01-01", sex: "male", capabilities: ["member", "bishop"] });
  const clerk = await seedMember(h, { givenName: "Clerk", birthDate: "1961-01-01", sex: "male", capabilities: ["member", "clerk"] });
  const waiting = must(await asActor(h, sam, (tx) => pendingJoinRequests(tx, sam)));
  const requestId = waiting[0]?.requestId ?? "";
  for (const seat of [bishop, clerk, nolan]) {
    const refused = await asActor(h, seat, (tx) => decideJoinRequest(tx, seat, clock, requestId, true));
    assert.equal(refused.ok ? "" : refused.family, "forbidden");
  }
  assert.deepEqual(await ownerRows(h, "SELECT state FROM join_request WHERE request_id = $1::uuid", [requestId]), [{ state: "waiting" }]);
  // Forge an accepted request decided by the clerk: the membership rule still refuses it.
  const forged = (await ownerRows<{ id: string; person: string }>(
    h,
    `WITH p AS (SELECT person_id FROM people_profile WHERE given_name = 'Ada')
     INSERT INTO join_request (tenant_id, request_id, given_name, birth_date, phone, status_token_hash, person_id, state, created_at, decided_by, decided_at)
     SELECT $1::uuid, gen_random_uuid(), 'Ada', '1981-01-01', '+15550124400', 'forged-hash', p.person_id, 'accepted', now(), $2::uuid, now() FROM p
     RETURNING request_id::text AS id, person_id::text AS person`,
    [clerk.tenantId, clerk.actorId],
  ))[0];
  const viaClerk = await asActor(h, clerk, (tx) =>
    tx.query<{ granted: boolean }>("SELECT seats_people_grant_membership($1::uuid, 'join-request', $2::uuid) AS granted", [forged?.person, forged?.id]),
  );
  assert.deepEqual(viaClerk, [{ granted: false }]);
  await ownerRows(h, "UPDATE join_request SET decided_by = $2::uuid WHERE request_id = $1::uuid", [forged?.id, sam.actorId]);
  const viaSam = await asActor(h, sam, (tx) =>
    tx.query<{ granted: boolean }>("SELECT seats_people_grant_membership($1::uuid, 'join-request', $2::uuid) AS granted", [forged?.person, forged?.id]),
  );
  assert.deepEqual(viaSam, [{ granted: true }], "control: the same basis decided by a super-leader is accepted");
});

test("N5: a refused join leaves no record, entry or pending number that a later sign-in could prove", async () => {
  const link = must(await asActor(h, parent, (tx) => createInvitation(tx, parent, clock, "membership", null)));
  const parentSignIn = (await identityOf(h, parent.actorId)) ?? { authUserId: "" };
  const taken = await anonymous(h, (tx) => joinFromInvitation(tx, parentSignIn, clock, { token: link.token, givenName: "Iris", birthDate: "1988-01-01", roles: { rider: true, driver: false } }));
  assert.equal(taken.ok ? "" : taken.message, NUMBER_TAKEN);
  assert.equal((await ownerRows(h, "SELECT 1 FROM people_profile WHERE given_name = 'Iris'")).length, 0, "no record");
  assert.equal((await ownerRows(h, "SELECT 1 FROM enrollment_entry WHERE invitation_id = $1::uuid", [link.invitationId])).length, 0, "no entry");
  assert.equal((await ownerRows(h, "SELECT 1 FROM contact_point WHERE state = 'pending'")).length, 0, "no pending number");
  const iris = await signedInIdentity(h, "+15550124501");
  const joined = must(await anonymous(h, (tx) => joinFromInvitation(tx, iris, clock, { token: link.token, givenName: "Iris", birthDate: "1988-01-01", roles: { rider: true, driver: false } })));
  assert.deepEqual(
    await ownerRows(h, "SELECT value, state FROM contact_point WHERE person_id = $1::uuid", [joined.personId]),
    [{ value: "+15550124501", state: "verified" }],
    "control: her own sign-in proves only her own number",
  );
});
