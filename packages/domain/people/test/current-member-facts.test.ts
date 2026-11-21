/** Scripted SQL rows: behavior/adapter contract proof only, not PostgreSQL/RLS or browser evidence. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Tx } from "@seats/db";
import { readCurrentMemberFacts } from "../src/current-member-facts.ts";

const PRINCIPAL = "10000000-0000-4000-8000-000000000011";
const CHILD = "10000000-0000-4000-8000-000000000012";
const WARD = "10000000-0000-4000-8000-000000000001";
const OTHER = "10000000-0000-4000-8000-000000000002";
const actor = { actorId: PRINCIPAL, tenantId: WARD, capabilities: ["member"] };
const profile = (id: string, birth = "1988-05-02") => ({ person_id: id, given_name: "Synthetic",
  birth_date: birth, sex: "female", car_seat_need: "none", account_state: "claimed", message_language: "en",
  household_notices: true, created_by: PRINCIPAL, revision: 1 });

function harness() {
  const state = {
    contextTenant: WARD, contextActor: PRINCIPAL, member: true, version: 7 as number,
    principal: profile(PRINCIPAL), subject: profile(CHILD, "2019-03-14"), available: true,
    household: "house-a" as string | null, principalHousehold: "house-a" as string | null,
    guardian: false, guardianState: "proposed", notices: true,
    consentState: "given", consentTime: "2026-10-07T12:00:00.000Z", phone: "+15550000011",
    calls: [] as string[],
  };
  const tx: Tx = { async query<T extends Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
    state.calls.push(sql);
    let rows: unknown[];
    if (sql.includes("AS tenant_id") && sql.includes("AS actor_id")) rows = [{ tenant_id: state.contextTenant, actor_id: state.contextActor }];
    else if (sql.includes("FROM membership")) {
      assert.equal(params[0], PRINCIPAL);
      assert.match(sql, /tenant_id = NULLIF\(current_setting\('seats.tenant_id'/);
      rows = state.member ? [{ capabilities: ["member"] }] : [];
    } else if (sql.includes("FROM tenant_stream")) rows = [{ version: state.version }];
    else if (sql.includes("FROM people_profile")) rows = params[0] === PRINCIPAL ? [state.principal] : state.available ? [state.subject] : [];
    else if (sql.includes("FROM (SELECT 1) seed")) {
      assert.deepEqual(params.slice(0, 2), [PRINCIPAL, params[1]]);
      assert.match(sql, /hm.left_on IS NULL AND hm.joined_on <= \$3::date/);
      assert.match(sql, /g.state = 'accepted'/);
      assert.match(sql, /FROM text_consent c/);
      assert.match(sql, /ORDER BY c.phone/);
      rows = [{ household_id: state.household, principal_household_id: state.principalHousehold,
        household: state.household ? { household_id: state.household, joined_on: "2026-10-01", left_on: null } : null,
        principal_household: state.principalHousehold ? { household_id: state.principalHousehold, joined_on: "2026-10-01", left_on: null } : null,
        guardian_accepted: state.guardian, guardian: [{ state: state.guardianState, notices_on: state.notices }],
        consent: [{ state: state.consentState, recorded_at: state.consentTime, phone: state.phone }],
        contacts: [{ contact_id: "contact-a", value: state.phone, state: "verified" }] }];
    } else throw new Error(`Unexpected SQL: ${sql}`);
    return rows as T[];
  } };
  const read = (ids = [PRINCIPAL], occurrence = "2026-10-11", today = "2026-10-07") => readCurrentMemberFacts(tx, actor, ids, occurrence, today);
  return { state, tx, read };
}

test("a principal under 14 is refused on a self-request; an adult self-request stays self", async () => {
  // what_bug_this_catches: memberFactPowers denying self under 14 while this read still returns self.
  const h = harness();
  h.state.principal.birth_date = "2014-01-01";
  const child = await h.read([PRINCIPAL], "2026-10-11", "2026-10-11");
  assert.equal(child.ok, false);
  h.state.principal.birth_date = "1988-05-02";
  const adult = await h.read([PRINCIPAL], "2026-10-11", "2026-10-11");
  assert.equal(adult.ok, true);
  if (adult.ok) assert.equal(adult.value.people[0]?.requestAuthority, "self");
});

test("self facts use occurrence date and expose minimal revision context, never contact/name/birth date", async () => {
  // what_bug_this_catches: caller identity or current-day age leaked into Sunday's pairing inputs.
  const h = harness();
  h.state.principal.birth_date = "2008-10-10";
  const before = await h.read([PRINCIPAL], "2026-10-09");
  const sunday = await h.read();
  assert.equal(before.ok && before.value.people[0]?.age, 17);
  assert.equal(sunday.ok && sunday.value.people[0]?.age, 18);
  assert.ok(sunday.ok);
  assert.equal(sunday.value.tenantVersion, "7");
  assert.equal(sunday.value.people[0]?.requestAuthority, "self");
  assert.equal(sunday.value.held, false);
  assert.match(sunday.value.people[0]!.revision.authority, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(sunday), /Synthetic|15550000011|birth_date|2008-10-10/);
});

test("foreign household, missing subject and foreign ward return neutral denial with positive own control", async () => {
  // what_bug_this_catches: membership or guessed person ID becoming a same-ward directory.
  const h = harness();
  assert.equal((await h.read([CHILD])).ok, true);
  h.state.principalHousehold = "house-b";
  const foreignHousehold = await h.read([CHILD]);
  h.state.available = false;
  assert.deepEqual(await h.read([CHILD]), foreignHousehold);
  h.state.contextTenant = OTHER;
  const count = h.state.calls.length;
  assert.deepEqual(await h.read([CHILD]), foreignHousehold);
  assert.equal(h.state.calls.length, count + 1, "wrong context cannot read profiles/consent");
});

test("accepted guardian works outside household; removal/dispute/proposal never carries authority", async () => {
  // what_bug_this_catches: removed guardian retained through an old request or session.
  const h = harness();
  h.state.household = null;
  h.state.principalHousehold = null;
  h.state.guardian = true;
  h.state.guardianState = "accepted";
  const allowed = await h.read([CHILD]);
  assert.ok(allowed.ok);
  assert.equal(allowed.value.people[0]?.principalIsGuardian, true);
  assert.equal(allowed.value.people[0]?.requestAuthority, "guardian");
  for (const state of ["removed", "disputed", "proposed"]) {
    h.state.guardian = false; h.state.guardianState = state;
    assert.equal((await h.read([CHILD])).ok, false, state);
  }
});

test("guardian ends at18 on occurrence and now; household request rights remain separate", async () => {
  // what_bug_this_catches: same-household or historical guardian relation used as own-child at18.
  const h = harness(); h.state.subject.birth_date = "2008-10-10";
  h.state.guardian = true; h.state.guardianState = "accepted";
  const before = await h.read([CHILD], "2026-10-09");
  assert.ok(before.ok && before.value.people[0]?.principalIsGuardian);
  const sunday = await h.read([CHILD]);
  assert.ok(sunday.ok);
  assert.equal(sunday.value.people[0]?.age, 18);
  assert.equal(sunday.value.people[0]?.principalIsGuardian, false);
  assert.equal(sunday.value.people[0]?.requestAuthority, "household-adult");
  h.state.household = null;
  assert.equal((await h.read([CHILD])).ok, false);
  assert.equal((await h.read([CHILD], "2026-10-09", "2026-10-12")).ok, false, "past minor date cannot restore current guardian rights");
});

test("shared household never invents guardian; teen has no authority for another household member", async () => {
  const h = harness();
  const result = await h.read([CHILD]); assert.ok(result.ok);
  assert.equal(result.value.people[0]?.principalIsGuardian, false);
  h.state.principal.birth_date = "2010-01-01";
  assert.equal((await h.read([CHILD])).ok, false);
  assert.equal((await h.read()).ok, true);
});

test("unknown/future age, sex and restraint need stay explicit holds without inference", async () => {
  const h = harness();
  for (const birth of [null, "2030-01-01", "2026-02-31"] as const) {
    h.state.principal.birth_date = birth as unknown as string;
    h.state.principal.sex = "unspecified"; h.state.principal.car_seat_need = "unknown";
    const result = await h.read(); assert.ok(result.ok);
    assert.equal(result.value.held, true);
    assert.equal(result.value.people[0]?.age, null);
    assert.deepEqual(result.value.people[0]?.missing, ["birth_date", "sex", "car_seat_need"]);
  }
});

test("current consent, contact, profile and guardian transitions invalidate their revision digests", async () => {
  const h = harness();
  const a = await h.read([CHILD]); assert.ok(a.ok);
  h.state.consentState = "stopped"; h.state.consentTime = "2026-10-08T12:00:00.000Z";
  const b = await h.read([CHILD]); assert.ok(b.ok);
  assert.notEqual(a.value.people[0]?.revision.consent, b.value.people[0]?.revision.consent);
  assert.equal(a.value.people[0]?.revision.authority, b.value.people[0]?.revision.authority);
  h.state.phone = "+15550000012";
  const c = await h.read([CHILD]); assert.ok(c.ok);
  assert.notEqual(b.value.people[0]?.revision.consent, c.value.people[0]?.revision.consent);
  h.state.subject.revision++; h.state.notices = false;
  const d = await h.read([CHILD]); assert.ok(d.ok);
  assert.notEqual(c.value.people[0]?.revision.authority, d.value.people[0]?.revision.authority);
  assert.equal(d.value.people[0]?.revision.profile, 2);
  assert.equal(d.value.held, false, "STOP does not erase ride facts or create a send grant");
});

test("removed membership, wrong actor context and merged profile fail closed", async () => {
  const h = harness();
  assert.equal((await h.read()).ok, true);
  h.state.member = false; assert.equal((await h.read()).ok, false);
  h.state.member = true; h.state.contextActor = CHILD; assert.equal((await h.read()).ok, false);
  h.state.contextActor = PRINCIPAL; h.state.principal.account_state = "merged";
  assert.equal((await h.read()).ok, false);
});

test("invalid dates/duplicate IDs are rejected before SQL; invalid stream version is never normalized", async () => {
  const h = harness();
  for (const input of [[PRINCIPAL, PRINCIPAL], ["not-id"], []]) assert.equal((await h.read(input)).ok, false);
  assert.equal((await h.read([PRINCIPAL], "2026-02-31")).ok, false);
  assert.equal(h.state.calls.length, 0);
  for (const version of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    h.state.version = version;
    const result = await h.read(); assert.ok(!result.ok && result.family === "version_conflict");
  }
});
