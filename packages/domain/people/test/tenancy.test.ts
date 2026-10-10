/**
 * Tenant isolation of the proposed WP-02 tables, as the non-owner seats_app role with FORCE RLS.
 * Each denial has a control showing the same read succeeds for the owning ward.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fixedClock, type AuthorizedContext } from "@seats/shared";
import { addHouseholdPerson, loadProfile, must, travelerFacts, wardToday } from "../src/index.ts";
import { OTHER_WARD, anonymous, asActor, openHarness, seedMember, type Harness } from "./harness.ts";

const clock = fixedClock("2026-10-07T16:00:00.000Z");

let h: Harness;
let dana: AuthorizedContext;
let lars: AuthorizedContext;
let ella = "";

before(async () => {
  h = await openHarness();
  dana = await seedMember(h, { givenName: "Dana", birthDate: "1988-05-02", sex: "female" });
  lars = await seedMember(h, { givenName: "Lars", birthDate: "1980-01-01", sex: "male", tenantId: OTHER_WARD });
  ella = must(
    await asActor(h, dana, (tx) =>
      addHouseholdPerson(tx, dana, clock, { givenName: "Ella", birthDate: "2019-03-14", sex: "female", carSeatNeed: "needed" }, "2026-10-07"),
    ),
  ).personId;
});

after(async () => {
  await h.close();
});

test("another ward cannot read a Riverside person's profile or facts", async () => {
  assert.equal((await asActor(h, dana, (tx) => loadProfile(tx, ella)))?.givenName, "Ella", "control: Riverside reads it");
  assert.equal(await asActor(h, lars, (tx) => loadProfile(tx, ella)), null);
  const facts = await asActor(h, lars, (tx) => travelerFacts(tx, [ella], "2026-10-11"));
  assert.deepEqual(facts[0]?.missing, ["sex", "birth_date", "car_seat_need"]);
});

test("another ward cannot write into Riverside rows", async () => {
  await assert.rejects(
    asActor(h, lars, (tx) =>
      tx.query(
        `INSERT INTO household (tenant_id, household_id, started_on, created_by, created_at)
         VALUES ($1::uuid, gen_random_uuid(), '2026-10-07', $2::uuid, now())`,
        [dana.tenantId, lars.actorId],
      ),
    ),
    /row-level security/,
  );
  const updated = await asActor(h, lars, (tx) =>
    tx.query("UPDATE people_profile SET given_name = 'Changed' WHERE person_id = $1::uuid RETURNING person_id", [ella]),
  );
  assert.equal(updated.length, 0);
  assert.equal((await asActor(h, dana, (tx) => loadProfile(tx, ella)))?.givenName, "Ella");
});

test("without a tenant context seats_app sees no profiles and cannot read identity links at all", async () => {
  const rows = await anonymous(h, (tx) => tx.query("SELECT person_id FROM people_profile"));
  assert.equal(rows.length, 0);
  await assert.rejects(anonymous(h, (tx) => tx.query("SELECT * FROM person_auth_link")), /permission denied/);
});

test("wardToday refuses a ward outside the transaction's context instead of guessing another calendar", async () => {
  // 03:30 UTC on 2026-10-08 is still 2026-10-07 in the ward's New York time zone.
  const late = new Date("2026-10-08T03:30:00.000Z");
  await assert.rejects(asActor(h, lars, (tx) => wardToday(tx, dana.tenantId, late)), /not this transaction's context/);
  await assert.rejects(anonymous(h, (tx) => wardToday(tx, dana.tenantId, late)), /not this transaction's context/);
  assert.equal(await asActor(h, dana, (tx) => wardToday(tx, dana.tenantId, late)), "2026-10-07", "control: the ward's own local date");
});
