/**
 * Regression tests for the second review of WP-02 (RV0137 at e3c4b42): F11 (challenge issue and
 * sessions bound to the transaction's own context; no owner identity) and N2 (teen activation keeps
 * the guardian's numbers until a code is proven and re-checks 14-17 at completion). Real PostgreSQL.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTransactionContext } from "@seats/db";
import { addHouseholdPerson, inviteTeen, must } from "@seats/people";
import { OTHER_WARD, RIVERSIDE, anonymous, asActor, openHarness, ownerRows, seedMember, type Harness } from "@seats/people/test-harness";
import { fixedClock, type AuthorizedContext } from "@seats/shared";
import { FakeVerifySink, TEEN_AGE_ONLY, beginNumberChange, codeHash, completeActivation, confirmNumberChange, startActivation } from "../src/index.ts";

const clock = fixedClock("2026-10-08T15:00:00.000Z");
const sink = new FakeVerifySink();
let h: Harness;
let victim: AuthorizedContext;
let attacker: AuthorizedContext;

before(async () => {
  h = await openHarness();
  victim = await seedMember(h, { givenName: "Vera", birthDate: "1980-01-01", sex: "female", phone: "+15550120001" });
  attacker = await seedMember(h, { givenName: "Axel", birthDate: "1980-01-01", sex: "male", phone: "+15550120002", tenantId: OTHER_WARD });
});

after(async () => {
  await h.close();
});

const ISSUE = `SELECT seats_auth_issue_bound($1::uuid, 'number-change', 'phone', $2, $3::uuid, $4::uuid, $5::uuid, $6, $7::timestamptz, '10 minutes'::interval, 5, '1 hour'::interval) AS deliver`;

test("F11 probe: from another ward's context, a challenge for a Riverside member cannot be issued, so no session can follow", async () => {
  const challenge = "aaaaaaaa-0000-4000-8000-000000000001";
  const contact = (await ownerRows<{ id: string }>(h, "SELECT contact_id::text AS id FROM contact_point WHERE person_id = $1::uuid", [victim.actorId]))[0]?.id ?? "";
  await assert.rejects(
    asActor(h, attacker, (tx) => tx.query(ISSUE, [challenge, "+15550120001", RIVERSIDE, victim.actorId, contact, codeHash(challenge, "111111"), clock.now().toISOString()])),
    /does not match the transaction context/,
  );
  // Even claiming the victim's ward in the context, the person must be the context's own person.
  await assert.rejects(
    anonymous(h, async (tx) => {
      await setTransactionContext(tx, { tenantId: RIVERSIDE, actorId: attacker.actorId, capabilities: [] });
      return tx.query(ISSUE, [challenge, "+15550120001", RIVERSIDE, victim.actorId, contact, codeHash(challenge, "111111"), clock.now().toISOString()]);
    }),
    /does not match the transaction context/,
  );
  // And a contact that is not the person's own pending number is refused.
  await assert.rejects(
    anonymous(h, async (tx) => {
      await setTransactionContext(tx, { tenantId: RIVERSIDE, actorId: victim.actorId, capabilities: [] });
      return tx.query(ISSUE, [challenge, "+15550120001", RIVERSIDE, victim.actorId, contact, codeHash(challenge, "111111"), clock.now().toISOString()]);
    }),
    /pending number/,
  );
  assert.equal((await ownerRows(h, "SELECT 1 FROM sign_in_challenge WHERE challenge_id = $1::uuid", [challenge])).length, 0);
  assert.equal((await ownerRows(h, "SELECT 1 FROM auth_session WHERE person_id = $1::uuid", [victim.actorId])).length, 0);
});

test("F11: a proven number-change challenge never opens a session, and verify says only whether the number is taken", async () => {
  const lakesideAttacker = attacker;
  const issued = must(await asActor(h, lakesideAttacker, (tx) => beginNumberChange(tx, lakesideAttacker, clock, { phone: "+15550120001" })));
  if (issued.delivery) await sink.deliver(issued.delivery);
  const verified = await asActor(h, lakesideAttacker, async (tx) => {
    const rows = await tx.query<Record<string, unknown>>("SELECT * FROM seats_auth_verify($1::uuid, $2, $3::timestamptz)", [
      issued.challengeId,
      codeHash(issued.challengeId, sink.lastCode("+15550120001") ?? ""),
      clock.now().toISOString(),
    ]);
    const opened = await tx.query<{ opened: boolean }>("SELECT seats_auth_open_session($1::uuid, 'x', $2::timestamptz, $3::timestamptz) AS opened", [
      issued.challengeId,
      "2026-11-08T00:00:00Z",
      clock.now().toISOString(),
    ]);
    return { rows, opened: opened[0]?.opened };
  });
  assert.equal(verified.rows.length, 1);
  assert.equal(verified.rows[0]?.value_taken, true);
  assert.equal("value_owner" in (verified.rows[0] ?? {}), false, "no owner identity is returned");
  assert.ok(!JSON.stringify(verified.rows).includes(victim.actorId));
  assert.equal(verified.opened, false, "a number-change challenge never opens a session");
});

test("F11: a sign-up challenge with no consumed invitation or accepted join request opens no session", async () => {
  const loner = await seedMember(h, { givenName: "Lone", birthDate: "1981-01-01", sex: "female" });
  const challenge = "aaaaaaaa-0000-4000-8000-000000000002";
  const opened = await asActor(h, loner, async (tx) => {
    const contact = "aaaaaaaa-0000-4000-8000-000000000003";
    await tx.query(
      `INSERT INTO contact_point (tenant_id, contact_id, person_id, kind, value, state, sign_in, added_by, created_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'phone', '+15550120099', 'pending', true, $3::uuid, now())`,
      [loner.tenantId, contact, loner.actorId],
    );
    await tx.query(
      `SELECT seats_auth_issue_bound($1::uuid, 'sign-up', 'phone', '+15550120099', $2::uuid, $3::uuid, $4::uuid, $5, $6::timestamptz, '10 minutes'::interval, 5, '1 hour'::interval)`,
      [challenge, loner.tenantId, loner.actorId, contact, codeHash(challenge, "222222"), clock.now().toISOString()],
    );
    await tx.query("SELECT * FROM seats_auth_verify($1::uuid, $2, $3::timestamptz)", [challenge, codeHash(challenge, "222222"), clock.now().toISOString()]);
    const rows = await tx.query<{ opened: boolean }>("SELECT seats_auth_open_session($1::uuid, 'y', '2026-11-08T00:00:00Z', $2::timestamptz) AS opened", [
      challenge,
      clock.now().toISOString(),
    ]);
    return rows[0]?.opened;
  });
  assert.equal(opened, false);
});

test("N2: starting activation keeps the guardian's number; completing replaces it; an 18th birthday in between refuses", async () => {
  const elena = await seedMember(h, { givenName: "Elena", birthDate: "1983-03-03", sex: "female", phone: "+15550120010" });
  const sofia = must(
    await asActor(h, elena, (tx) =>
      addHouseholdPerson(tx, elena, clock, { givenName: "Sofia", birthDate: "2008-10-20", sex: "female", carSeatNeed: "none", phone: "+15550120011", iAmParentOrGuardian: true }, "2026-10-08"),
    ),
  ).personId;
  const invite = must(await asActor(h, elena, (tx) => inviteTeen(tx, elena, clock, sofia)));
  // 23:55 on Monday 2026-10-19 in New York: Sofia is 17. Five minutes after local midnight she is 18,
  // still inside the 10-minute code window, so only the completion-time age check can refuse.
  const eve = fixedClock("2026-10-20T03:55:00.000Z");
  const started = must(await anonymous(h, (tx) => startActivation(tx, eve, { token: invite.token, phone: "+15550120012" })));
  if (started.delivery) await sink.deliver(started.delivery);
  assert.deepEqual(
    await ownerRows(h, "SELECT value, state FROM contact_point WHERE person_id = $1::uuid AND value = '+15550120011'", [sofia]),
    [{ value: "+15550120011", state: "unverified" }],
    "the guardian-entered number is untouched before any code is proven",
  );
  const afterBirthday = fixedClock("2026-10-20T04:02:00.000Z");
  const late = await anonymous(h, (tx) => completeActivation(tx, afterBirthday, { token: invite.token, challengeId: started.challengeId, code: sink.lastCode("+15550120012") ?? "" }));
  assert.equal(late.ok, false);
  assert.equal(late.ok ? "" : late.message, TEEN_AGE_ONLY, "age is re-checked at completion");
  const again = must(await anonymous(h, (tx) => startActivation(tx, clock, { token: invite.token, phone: "+15550120012" })));
  if (again.delivery) await sink.deliver(again.delivery);
  must(await anonymous(h, (tx) => completeActivation(tx, clock, { token: invite.token, challengeId: again.challengeId, code: sink.lastCode("+15550120012") ?? "" })));
  assert.deepEqual(
    await ownerRows(h, "SELECT value, state FROM contact_point WHERE person_id = $1::uuid AND kind = 'phone' ORDER BY value, state", [sofia]),
    [
      { value: "+15550120011", state: "abandoned" },
      { value: "+15550120012", state: "abandoned" },
      { value: "+15550120012", state: "verified" },
    ],
    "the guardian's number and the first unfinished attempt are set aside only once a code is proven",
  );
});

test("F11 control: an ordinary sign-in still opens a session for a member", async () => {
  const issued = must(await asActor(h, victim, (tx) => beginNumberChange(tx, victim, clock, { phone: "+15550120020" })));
  if (issued.delivery) await sink.deliver(issued.delivery);
  must(await asActor(h, victim, (tx) => confirmNumberChange(tx, victim, clock, { challengeId: issued.challengeId, code: sink.lastCode("+15550120020") ?? "" })));
  const contact = await ownerRows<{ state: string }>(h, "SELECT state FROM contact_point WHERE person_id = $1::uuid AND value = '+15550120020'", [victim.actorId]);
  assert.deepEqual(contact, [{ state: "verified" }], "a number change in the member's own context still works");
});

test("N3: the ward half of the context check stands alone: same person id, other ward in context, Riverside requested", async () => {
  const challenge = "aaaaaaaa-0000-4000-8000-000000000009";
  const pending = "aaaaaaaa-0000-4000-8000-00000000000a";
  await ownerRows(
    h,
    `INSERT INTO contact_point (tenant_id, contact_id, person_id, kind, value, state, sign_in, added_by, created_at)
     VALUES ($1::uuid, $2::uuid, $3::uuid, 'phone', '+15550120077', 'pending', true, $3::uuid, now())`,
    [RIVERSIDE, pending, victim.actorId],
  );
  // The person half and the pending-contact half both pass here; only the ward half can refuse.
  await assert.rejects(
    anonymous(h, async (tx) => {
      await setTransactionContext(tx, { tenantId: OTHER_WARD, actorId: victim.actorId, capabilities: [] });
      return tx.query(ISSUE, [challenge, "+15550120077", RIVERSIDE, victim.actorId, pending, codeHash(challenge, "333333"), clock.now().toISOString()]);
    }),
    /does not match the transaction context/,
  );
  const control = await anonymous(h, async (tx) => {
    await setTransactionContext(tx, { tenantId: RIVERSIDE, actorId: victim.actorId, capabilities: [] });
    return tx.query<{ deliver: boolean }>(ISSUE, [challenge, "+15550120077", RIVERSIDE, victim.actorId, pending, codeHash(challenge, "333333"), clock.now().toISOString()]);
  });
  assert.equal(control.length, 1, "control: the matching ward issues");
});