/**
 * BL-006 v1 domain contract checks on real PostgreSQL as seats_app under RLS. Fixture: Ana Lopez joins
 * on 2026-10-07 for Sunday 2026-10-11 at 11:00; Daniel Kim; Marisol Vega with the join code; inviter
 * Irene; super-leader Sam; enrollment coordinator Nolan. Each joiner first signs in with the foundation's
 * phone code (a verified-identity fixture here; ruling decisions.T2-009); no consent is created by joining.
 * Fictional data.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { ADULTS_ONLY, OTHER_NUMBER, joinFromApprovedRequest, joinFromInvitation } from "@seats/auth";
import {
  JOIN_CODE_LIMIT_PER_HOUR,
  PARTICIPATION_NOTICE,
  UNUSABLE_LINK,
  WAITING_FOR_APPROVAL,
  createInvitation,
  decideJoinRequest,
  driverAskReady,
  joinStatus,
  must,
  pendingJoinRequests,
  revokeInvitation,
  setJoinCode,
  submitJoinCode,
} from "@seats/people";
import { OTHER_WARD, anonymous, asActor, openHarness, ownerRows, seedMember, signedInIdentity, type Harness } from "@seats/people/test-harness";
import { fixedClock, type AuthorizedContext } from "@seats/shared";

const clock = fixedClock("2026-10-07T18:00:00.000Z");
const SUNDAY = "2026-10-11";
const RIDER = { rider: true, driver: false };

let h: Harness;
let irene: AuthorizedContext;
let sam: AuthorizedContext;
let nolan: AuthorizedContext;

async function invite(by: AuthorizedContext = irene): Promise<{ invitationId: string; token: string }> {
  return must(await asActor(h, by, (tx) => createInvitation(tx, by, clock, "membership", null)));
}

/** Signs in with the phone (the foundation's verified identity) and joins from the link. */
async function join(token: string, phone: string, input: Partial<Parameters<typeof joinFromInvitation>[3]> = {}, at = clock) {
  const identity = await signedInIdentity(h, phone);
  return anonymous(h, (tx) => joinFromInvitation(tx, identity, at, { token, roles: RIDER, ...input }));
}

async function nothingFor(personId: string): Promise<void> {
  assert.equal((await ownerRows(h, "SELECT 1 FROM text_consent WHERE person_id = $1::uuid", [personId])).length, 0, "no consent");
  assert.equal((await ownerRows(h, "SELECT 1 FROM domain_outbox WHERE payload::text LIKE $1", [`%${personId}%`])).length, 0, "no text");
}

before(async () => {
  h = await openHarness();
  irene = await seedMember(h, { givenName: "Irene", birthDate: "1975-01-01", sex: "female", phone: "+15550106001" });
  sam = await seedMember(h, { givenName: "Sam", birthDate: "1970-07-07", sex: "male", capabilities: ["member", "super-leader"] });
  nolan = await seedMember(h, { givenName: "Nolan", birthDate: "1968-08-08", sex: "female", capabilities: ["member", "enrollment-coordinator"] });
});

after(async () => {
  await h.close();
});

test("BL-006.A1 rider-only entry: membership and a rider role, her message language, no driver enrollment and no consent", async () => {
  const link = await invite();
  const joined = must(await join(link.token, "+15550106010", { givenName: "Ana", birthDate: "1993-06-06", messageLanguage: "es" }));
  assert.equal(joined.member, true);
  assert.deepEqual(await ownerRows(h, "SELECT capabilities FROM membership WHERE person_id = $1::uuid", [joined.personId]), [{ capabilities: ["member"] }]);
  assert.deepEqual(await ownerRows(h, "SELECT rider, driver FROM role_choice WHERE person_id = $1::uuid", [joined.personId]), [{ rider: true, driver: false }]);
  assert.deepEqual(await ownerRows(h, "SELECT message_language FROM people_profile WHERE person_id = $1::uuid", [joined.personId]), [{ message_language: "es" }]);
  const ask = await asActor(h, irene, (tx) => driverAskReady(tx, joined.personId, SUNDAY, { licenseAttested: false, vehicleDeclared: false }));
  assert.ok(ask.missing.includes("driver-role"), "no driver enrollment");
  await nothingFor(joined.personId);
});

test("BL-006.A2 rider and driver: both roles, but no driver ask until 18+, a license attestation and vehicle details", async () => {
  const link = await invite();
  const joined = must(await join(link.token, "+15550106020", { givenName: "Daniel", birthDate: "1990-02-02", roles: { rider: true, driver: true } }));
  assert.deepEqual(await ownerRows(h, "SELECT rider, driver FROM role_choice WHERE person_id = $1::uuid", [joined.personId]), [{ rider: true, driver: true }]);
  const notYet = await asActor(h, irene, (tx) => driverAskReady(tx, joined.personId, SUNDAY, { licenseAttested: false, vehicleDeclared: false }));
  assert.deepEqual(notYet, { ready: false, missing: ["license-attestation", "vehicle-details"] });
  const ready = await asActor(h, irene, (tx) => driverAskReady(tx, joined.personId, SUNDAY, { licenseAttested: true, vehicleDeclared: true }));
  assert.deepEqual(ready, { ready: true, missing: [] }, "control: with WP-03's facts the ask may start");
  await nothingFor(joined.personId);
});

test("BL-006.A3 a join code waits for a super-leader; no person, membership or text until approval and her own acceptance", async () => {
  must(await asActor(h, sam, (tx) => setJoinCode(tx, sam, clock, "RIVERSIDE-2026")));
  const submitted = must(await anonymous(h, (tx) => submitJoinCode(tx, clock, { code: "riverside-2026", givenName: "Marisol", birthDate: "1988-09-09", phone: "+15550106030", origin: "203.0.113.30" })));
  assert.equal(submitted.message, WAITING_FOR_APPROVAL);
  assert.equal((await ownerRows(h, "SELECT 1 FROM people_profile WHERE given_name = 'Marisol'")).length, 0, "no person yet");
  assert.equal((await ownerRows(h, "SELECT 1 FROM domain_outbox WHERE payload::text LIKE '%+15550106030%'")).length, 0);
  assert.equal((await anonymous(h, (tx) => joinStatus(tx, submitted.statusToken))).message, WAITING_FOR_APPROVAL);
  const coordinatorView = await asActor(h, nolan, (tx) => pendingJoinRequests(tx, nolan));
  assert.equal(coordinatorView.ok, false, "the enrollment coordinator seat does not approve join codes");
  const list = must(await asActor(h, sam, (tx) => pendingJoinRequests(tx, sam)));
  assert.deepEqual(list.map((row) => row.givenName), ["Marisol"]);
  const marisol = await signedInIdentity(h, "+15550106030");
  const early = await anonymous(h, (tx) => joinFromApprovedRequest(tx, marisol, clock, { statusToken: submitted.statusToken, roles: RIDER }));
  assert.equal(early.ok, false, "nothing to accept before approval");
  must(await asActor(h, sam, (tx) => decideJoinRequest(tx, sam, clock, list[0]?.requestId ?? "", true)));
  assert.equal((await ownerRows(h, "SELECT 1 FROM membership m JOIN people_profile p ON p.person_id = m.person_id WHERE p.given_name = 'Marisol'")).length, 0, "approval alone is no membership");
  const otherPhone = await signedInIdentity(h, "+15550106039");
  const wrong = await anonymous(h, (tx) => joinFromApprovedRequest(tx, otherPhone, clock, { statusToken: submitted.statusToken, roles: RIDER }));
  assert.equal(wrong.ok ? "" : wrong.message, OTHER_NUMBER, "only the number she gave can accept");
  const joined = must(await anonymous(h, (tx) => joinFromApprovedRequest(tx, marisol, clock, { statusToken: submitted.statusToken, roles: RIDER })));
  assert.equal(joined.member, true);
  assert.equal((await anonymous(h, (tx) => joinStatus(tx, submitted.statusToken))).state, "accepted");
  await nothingFor(joined.personId);
});

test("BL-006.A4 a revoked invitation refuses neutrally and creates nothing, so nothing can be merged; the right person is invited afresh", async () => {
  const link = await invite();
  must(await asActor(h, irene, (tx) => revokeInvitation(tx, irene, clock, link.invitationId)));
  const done = await join(link.token, "+15550106040", { givenName: "Wendy", birthDate: "1985-05-05" });
  assert.equal(done.ok ? "" : done.message, UNUSABLE_LINK);
  assert.equal((await ownerRows(h, "SELECT 1 FROM people_profile WHERE given_name = 'Wendy'")).length, 0, "no partial record");
  assert.equal((await ownerRows(h, "SELECT 1 FROM enrollment_entry WHERE invitation_id = $1::uuid", [link.invitationId])).length, 0);
  assert.equal((await ownerRows(h, "SELECT 1 FROM identity_link")).length, 0, "nothing merged or linked");
  const fresh = await invite();
  must(await join(fresh.token, "+15550106041", { givenName: "Wanda", birthDate: "1986-06-06" }));
});

test("BL-006.G1 expired, revoked, used, other-community and unknown links all get one neutral answer and create nothing", async () => {
  const used = await invite();
  must(await join(used.token, "+15550106055", { givenName: "Una", birthDate: "1991-01-01" }));
  const before = (await ownerRows<{ n: number }>(h, "SELECT count(*)::int AS n FROM membership"))[0]?.n;
  const people = (await ownerRows<{ n: number }>(h, "SELECT count(*)::int AS n FROM people_profile"))[0]?.n;
  const expired = await invite();
  const late = fixedClock("2026-10-30T18:00:00.000Z");
  const revoked = await invite();
  must(await asActor(h, irene, (tx) => revokeInvitation(tx, irene, clock, revoked.invitationId)));
  const lars = await seedMember(h, { givenName: "Lars", birthDate: "1980-01-01", sex: "male", tenantId: OTHER_WARD });
  const lakeside = await invite(lars);
  const attempts = [
    await join(expired.token, "+15550106050", { givenName: "X", birthDate: "1990-01-01" }, late),
    await join(revoked.token, "+15550106051", { givenName: "X", birthDate: "1990-01-01" }),
    await join(lakeside.token, "+15550106052", { givenName: "X", birthDate: "1990-01-01", expectedTenantId: irene.tenantId }),
    await join("never-issued", "+15550106053", { givenName: "X", birthDate: "1990-01-01" }),
    await join(used.token, "+15550106056", { givenName: "X", birthDate: "1990-01-01" }),
  ];
  for (const attempt of attempts) {
    assert.equal(attempt.ok ? "" : attempt.message, UNUSABLE_LINK);
  }
  assert.equal((await ownerRows<{ n: number }>(h, "SELECT count(*)::int AS n FROM membership"))[0]?.n, (before ?? 0) + 1, "only Lars's own seeded membership was added");
  assert.equal((await ownerRows<{ n: number }>(h, "SELECT count(*)::int AS n FROM people_profile"))[0]?.n, (people ?? 0) + 1, "and only his record");
  const minor = await invite();
  const underage = await join(minor.token, "+15550106054", { givenName: "Teen", birthDate: "2010-01-01" });
  assert.equal(underage.ok ? "" : underage.message, ADULTS_ONLY, "an invitation creates no adult membership for a minor");
});

test("BL-006.G2 the participation notice is the person's own statement and Seats only coordinates; no verified/screened/safe label", () => {
  assert.match(PARTICIPATION_NOTICE, /own statement/);
  assert.match(PARTICIPATION_NOTICE, /only coordinates/);
  assert.doesNotMatch(PARTICIPATION_NOTICE, /\b(verified|screened|safe driver|approved driver)\b/i);
});

test("BL-006.G3 (schema part) no price, fee or payment field exists", async () => {
  const MONEY = `SELECT table_name, column_name FROM information_schema.columns
    WHERE table_schema = 'public' AND (column_name ILIKE '%price%' OR column_name ILIKE '%fee%' OR column_name ILIKE '%payment%' OR column_name ILIKE '%amount%')`;
  await ownerRows(h, "ALTER TABLE role_choice ADD COLUMN ride_fee numeric");
  assert.equal((await ownerRows(h, MONEY)).length, 1, "control: a planted money column is found");
  await ownerRows(h, "ALTER TABLE role_choice DROP COLUMN ride_fee");
  assert.deepEqual(await ownerRows(h, MONEY), []);
});

test("BL-006.G4 forty strangers with a public code each wait, are rate-limited, get no text, and nothing admits anyone automatically", async () => {
  const outcomes: string[] = [];
  for (let n = 0; n < 40; n += 1) {
    const result = await anonymous(h, (tx) =>
      submitJoinCode(tx, fixedClock("2026-10-08T12:00:00.000Z"), { code: "RIVERSIDE-2026", givenName: `Stranger${n}`, birthDate: "1990-01-01", phone: `+1555019${String(n).padStart(4, "0")}`, origin: `198.51.100.${n}` }),
    );
    outcomes.push(result.ok ? result.value.message : result.reason);
  }
  assert.equal(outcomes.filter((outcome) => outcome === WAITING_FOR_APPROVAL).length, JOIN_CODE_LIMIT_PER_HOUR);
  assert.equal(outcomes.filter((outcome) => outcome === "rate").length, 40 - JOIN_CODE_LIMIT_PER_HOUR);
  assert.equal((await ownerRows(h, "SELECT 1 FROM people_profile WHERE given_name LIKE 'Stranger%'")).length, 0, "no person, membership or text");
  assert.equal((await ownerRows(h, "SELECT 1 FROM domain_outbox WHERE payload::text LIKE '%+1555019%'")).length, 0);
  const AUTO = `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND (column_name ILIKE '%auto%approv%' OR column_name ILIKE '%anyone%')`;
  assert.deepEqual(await ownerRows(h, AUTO), [], "no 'anyone may join' setting exists");
  const status = await anonymous(h, (tx) => joinStatus(tx, "unknown-token"));
  assert.deepEqual(Object.keys(status).sort(), ["message", "state"], "the public status page shows no counts or members");
});

test("BL-006.G5 (WP-02 part) joining takes no area, and no area or postal field exists to decide or count members", async () => {
  const AREA = `SELECT table_name, column_name FROM information_schema.columns
    WHERE table_schema = 'public' AND (column_name ILIKE '%area%' OR column_name ILIKE '%zip%' OR column_name ILIKE '%postal%' OR column_name ILIKE '%region%')`;
  await ownerRows(h, "ALTER TABLE role_choice ADD COLUMN service_area text");
  assert.equal((await ownerRows(h, AREA)).length, 1, "control");
  await ownerRows(h, "ALTER TABLE role_choice DROP COLUMN service_area");
  assert.deepEqual(await ownerRows(h, AREA), []);
});
