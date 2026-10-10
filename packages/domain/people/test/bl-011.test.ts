/**
 * BL-011 v1 domain contract checks (variant domain/source-scenario-fixture) on real PostgreSQL, run as
 * the non-owner seats_app role under RLS. Fixture: Wednesday 2026-10-07, Sunday 2026-10-11 at 11:00,
 * Dana Bennett with Paul, Ella (7) and Noah (17, turns 18 on Saturday 2026-10-10). Fictional data.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fixedClock, type AuthorizedContext } from "@seats/shared";
import {
  FACT_QUESTIONS,
  FACT_REASON,
  addHouseholdPerson,
  answerGuardianProposal,
  attestParent,
  endGuardianLink,
  isOwnChild,
  must,
  parentRecord,
  partyHold,
  proposeGuardian,
  runCommand,
  travelerFacts,
  updateFacts,
} from "../src/index.ts";
import { asActor, openHarness, ownerRows, seedMember, type Harness } from "./harness.ts";

const clock = fixedClock("2026-10-07T16:00:00.000Z");
const WEDNESDAY = "2026-10-07";
const SUNDAY = "2026-10-11";

let h: Harness;
let dana: AuthorizedContext;
let paul: AuthorizedContext;
let ella = "";
let noah = "";
let paulRecord = "";

before(async () => {
  h = await openHarness();
  dana = await seedMember(h, { givenName: "Dana", birthDate: "1988-05-02", sex: "female", phone: "+15550101101" });
  paul = await seedMember(h, { givenName: "Paul", birthDate: "1986-09-21", sex: "male", phone: "+15550101102" });
});

after(async () => {
  await h.close();
});

test("BL-011.A1 each fact question says why it is asked, and the facts are stored as entered", async () => {
  assert.deepEqual(
    FACT_QUESTIONS.map((question) => question.reason),
    [FACT_REASON, FACT_REASON, FACT_REASON],
  );
  assert.equal(FACT_REASON, "Used only to check who may ride together.");
  const added = must(
    await asActor(h, dana, (tx) =>
      addHouseholdPerson(tx, dana, clock, { givenName: "Ella", birthDate: "2019-03-14", sex: "female", carSeatNeed: "needed" }, WEDNESDAY),
    ),
  );
  ella = added.personId;
  const stored = await ownerRows<{ sex: string; birth_date: string; car_seat_need: string; account_state: string }>(
    h,
    "SELECT sex, birth_date::text, car_seat_need, account_state FROM people_profile WHERE person_id = $1::uuid",
    [ella],
  );
  assert.deepEqual(stored, [{ sex: "female", birth_date: "2019-03-14", car_seat_need: "needed", account_state: "record" }]);
});

test("BL-011.A2 a declined sex is unspecified, 'not sure' is unknown (never none), nothing is inferred and the party is held", async () => {
  const added = must(
    await asActor(h, dana, (tx) =>
      addHouseholdPerson(tx, dana, clock, { givenName: "Paul", birthDate: "1986-09-21", sex: null, carSeatNeed: "none" }, WEDNESDAY),
    ),
  );
  paulRecord = added.personId;
  const revision = (await ownerRows<{ revision: number }>(h, "SELECT revision FROM people_profile WHERE person_id = $1::uuid", [ella]))[0]?.revision ?? 0;
  must(await asActor(h, dana, (tx) => updateFacts(tx, dana, clock, ella, revision, { carSeatNeed: "not-sure" })));
  const facts = await asActor(h, dana, (tx) => travelerFacts(tx, [paulRecord, ella], SUNDAY));
  assert.equal(facts[0]?.sex, "unspecified", "a male-sounding name infers nothing");
  assert.deepEqual(facts[0]?.missing, ["sex"]);
  assert.equal(facts[1]?.carSeatNeed, "unknown");
  assert.notEqual(facts[1]?.carSeatNeed, "none");
  const hold = await asActor(h, dana, (tx) => partyHold(tx, [paulRecord, ella], SUNDAY));
  assert.equal(hold.held, true, "held for a leader; Ella is placed in no car");
  assert.deepEqual(hold.missing, [
    { personId: paulRecord, facts: ["sex"] },
    { personId: ella, facts: ["car_seat_need"] },
  ]);
});

test("BL-011.A3 the adding adult's tick creates a time-stamped parent-or-guardian record", async () => {
  const added = must(
    await asActor(h, dana, (tx) =>
      addHouseholdPerson(
        tx,
        dana,
        clock,
        { givenName: "Noah", birthDate: "2008-10-10", sex: "male", carSeatNeed: "none", iAmParentOrGuardian: true },
        WEDNESDAY,
      ),
    ),
  );
  noah = added.personId;
  const linkEll = must(await asActor(h, dana, (tx) => attestParent(tx, dana, clock, ella, WEDNESDAY)));
  const rows = await ownerRows<{ adult_id: string; basis: string; state: string; accepted_at: string }>(
    h,
    "SELECT adult_id::text, basis, state, accepted_at::text FROM guardian_link WHERE link_id = $1::uuid",
    [linkEll],
  );
  assert.equal(rows[0]?.adult_id, dana.actorId);
  assert.equal(rows[0]?.basis, "attested");
  assert.equal(rows[0]?.state, "accepted");
  assert.ok(rows[0]?.accepted_at.startsWith("2026-10-07 16:00:00"), rows[0]?.accepted_at);
  assert.equal(await asActor(h, dana, (tx) => parentRecord(tx, dana.actorId, ella, SUNDAY)), "recorded");
  assert.ok(added.guardianLinkId);
});

test("BL-011.A4 a shared household is not a parent record: Paul sees a missing fact for Ella", async () => {

  // Paul's own account joins Dana's household; that alone records nothing for Ella.
  await ownerRows(
    h,
    `INSERT INTO household_member (tenant_id, household_id, person_id, joined_on, added_by)
     SELECT tenant_id, household_id, $1::uuid, '2026-10-07', $2::uuid FROM household_member WHERE person_id = $2::uuid AND left_on IS NULL`,
    [paul.actorId, dana.actorId],
  );
  assert.equal(await asActor(h, paul, (tx) => parentRecord(tx, paul.actorId, ella, SUNDAY)), "missing fact");
  assert.equal(await asActor(h, paul, (tx) => isOwnChild(tx, paul.actorId, ella, SUNDAY)), false);
  const links = await ownerRows(h, "SELECT 1 FROM guardian_link WHERE adult_id = $1::uuid", [paul.actorId]);
  assert.equal(links.length, 0);
});

test("BL-011.A5 only the holder adds another adult, and the record exists once that adult accepts", async () => {
  const denied = await asActor(h, paul, (tx) => proposeGuardian(tx, paul, clock, { minorId: ella, adultId: paul.actorId, on: WEDNESDAY }));
  assert.equal(denied.ok, false);
  assert.equal(denied.ok ? "" : denied.family, "forbidden");
  const linkId = must(await asActor(h, dana, (tx) => proposeGuardian(tx, dana, clock, { minorId: ella, adultId: paul.actorId, on: WEDNESDAY })));
  assert.equal(await asActor(h, paul, (tx) => parentRecord(tx, paul.actorId, ella, SUNDAY)), "missing fact", "proposed is not recorded");
  const byDana = await asActor(h, dana, (tx) => answerGuardianProposal(tx, dana, clock, linkId, true));
  assert.equal(byDana.ok, false, "nobody accepts for Paul");
  assert.equal(must(await asActor(h, paul, (tx) => answerGuardianProposal(tx, paul, clock, linkId, true))), "accepted");
  const rows = await ownerRows<{ basis: string; accepted_at: string | null }>(
    h,
    "SELECT basis, accepted_at::text FROM guardian_link WHERE link_id = $1::uuid",
    [linkId],
  );
  assert.equal(rows[0]?.basis, "holder-added");
  assert.ok(rows[0]?.accepted_at);
  assert.equal(await asActor(h, paul, (tx) => parentRecord(tx, paul.actorId, ella, SUNDAY)), "recorded");
});

test("BL-011.A6 the record ends at 18, judged on the Sunday in question", async () => {
  assert.equal(await asActor(h, dana, (tx) => parentRecord(tx, dana.actorId, noah, "2026-10-09")), "recorded");
  assert.equal(await asActor(h, dana, (tx) => parentRecord(tx, dana.actorId, noah, SUNDAY)), "ended at 18");
  assert.equal(await asActor(h, dana, (tx) => isOwnChild(tx, dana.actorId, noah, SUNDAY)), false);
  const facts = await asActor(h, dana, (tx) => travelerFacts(tx, [noah], SUNDAY));
  assert.equal(facts[0]?.age, 18);
});

test("BL-011.G1 another adult cannot change a claimed adult's details (request half needs WP-04)", async () => {
  const revision = (await ownerRows<{ revision: number }>(h, "SELECT revision FROM people_profile WHERE person_id = $1::uuid", [paul.actorId]))[0]?.revision ?? 0;
  const refused = await asActor(h, dana, (tx) => updateFacts(tx, dana, clock, paul.actorId, revision, { sex: null }));
  assert.equal(refused.ok, false);
  assert.equal(refused.ok ? "" : refused.message, "That person is not available.", "review F21: neutral, names nobody");
  const unchanged = await ownerRows<{ sex: string }>(h, "SELECT sex FROM people_profile WHERE person_id = $1::uuid", [paul.actorId]);
  assert.equal(unchanged[0]?.sex, "male");
});

test("BL-011.G2 ending a record removes authority at once; another holder's change becomes a dispute for leaders", async () => {
  const link = (await ownerRows<{ link_id: string }>(h, "SELECT link_id::text FROM guardian_link WHERE adult_id = $1::uuid AND minor_id = $2::uuid AND state = 'accepted'", [paul.actorId, ella]))[0]?.link_id ?? "";
  const disputed = must(await asActor(h, dana, (tx) => endGuardianLink(tx, dana, clock, link, WEDNESDAY)));
  assert.equal(disputed, "disputed");
  assert.equal(await asActor(h, paul, (tx) => isOwnChild(tx, paul.actorId, ella, SUNDAY)), false, "Paul's open session loses authority on its next read");
  const items = await ownerRows<{ kind: string }>(h, "SELECT kind FROM people_leader_item WHERE subject_person_id = $1::uuid", [ella]);
  assert.deepEqual(items, [{ kind: "guardian-dispute" }]);
  const own = (await ownerRows<{ link_id: string }>(h, "SELECT link_id::text FROM guardian_link WHERE adult_id = $1::uuid AND minor_id = $2::uuid AND state = 'accepted'", [dana.actorId, ella]))[0]?.link_id ?? "";
  assert.equal(must(await asActor(h, dana, (tx) => endGuardianLink(tx, dana, clock, own, WEDNESDAY))), "removed");
  assert.equal(await asActor(h, dana, (tx) => parentRecord(tx, dana.actorId, ella, SUNDAY)), "missing fact");
});

test("BL-011.G2 concurrent-replay-restart: a replayed end command applies once and a racing reader sees the committed end", async () => {
  const mia = must(
    await asActor(h, dana, (tx) =>
      addHouseholdPerson(
        tx,
        dana,
        clock,
        { givenName: "Mia", birthDate: "2017-06-01", sex: "female", carSeatNeed: "needed", iAmParentOrGuardian: true },
        "2026-10-08",
      ),
    ),
  );
  const linkId = mia.guardianLinkId ?? "";
  const envelope = { command_id: "50000000-0000-4000-8000-000000000011", expected_version: 0, tenant_context: dana.tenantId, payload: { link_id: linkId } };
  const run = () => asActor(h, dana, (tx) => runCommand(tx, dana, envelope, clock, () => endGuardianLink(tx, dana, clock, linkId, "2026-10-08")));
  const [first, second] = await Promise.allSettled([run(), run()]);
  const outcomes = [first, second].map((result) => (result.status === "fulfilled" ? result.value.family : "aborted")).sort();
  assert.deepEqual(outcomes, ["already_applied", "committed"], "the duplicate waits on the ward lock and replays; it never aborts");
  const replay = await run();
  assert.equal(replay.family, "already_applied");
  const conflicting = await asActor(h, dana, (tx) =>
    runCommand(tx, dana, { ...envelope, payload: { link_id: "different" } }, clock, () => endGuardianLink(tx, dana, clock, linkId, "2026-10-08")),
  );
  assert.equal(conflicting.family, "idempotency_conflict");
  const ended = await ownerRows<{ state: string }>(h, "SELECT state FROM guardian_link WHERE link_id = $1::uuid", [linkId]);
  assert.deepEqual(ended, [{ state: "removed" }]);
  const receipts = await ownerRows(h, "SELECT 1 FROM command_receipt WHERE command_id = $1::uuid", [envelope.command_id]);
  assert.equal(receipts.length, 1);
});

const PREFERENCE_COLUMNS = `SELECT table_name, column_name FROM information_schema.columns
  WHERE table_schema = 'public' AND (column_name ILIKE '%prefer%' OR column_name ILIKE '%driver_sex%' OR column_name ILIKE '%sex_pref%')`;

test("BL-011.G3 no screen, setting or matching input can prefer or exclude drivers by sex", async () => {
  // Control: the scan must see a planted preference column, or its empty result proves nothing.
  await ownerRows(h, "ALTER TABLE people_profile ADD COLUMN driver_sex_preference text");
  assert.equal((await ownerRows(h, PREFERENCE_COLUMNS)).length, 1, "control column detected");
  await ownerRows(h, "ALTER TABLE people_profile DROP COLUMN driver_sex_preference");
  assert.deepEqual(await ownerRows(h, PREFERENCE_COLUMNS), []);
  const facts = await asActor(h, dana, (tx) => travelerFacts(tx, [ella], SUNDAY));
  assert.deepEqual(Object.keys(facts[0] ?? {}).sort(), ["age", "carSeatNeed", "missing", "personId", "sex"]);
});
