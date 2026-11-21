import assert from "node:assert/strict";
import { test } from "node:test";
import { supplyHouseholdMembership } from "../src/matching-supply-sql.ts";

const tenantId = "10000000-0000-4000-8000-000000000001";
const personId = "20000000-0000-4000-8000-000000000001";
const householdId = "ffffffff-ffff-4fff-8fff-ffffffffffff";
const current = { household_id: householdId, household_revision: 3, joined_on: "2026-10-04", left_on: null };

test("a current membership returns the household and a stable 64-hex revision", () => {
  const first = supplyHouseholdMembership(tenantId, personId, current);
  const second = supplyHouseholdMembership(tenantId, personId, current);
  assert.ok(first);
  assert.equal(first.householdId, householdId);
  assert.match(first.sourceRevision, /^[0-9a-f]{64}$/);
  assert.equal(second?.sourceRevision, first.sourceRevision);
  const otherTenant = supplyHouseholdMembership("10000000-0000-4000-8000-000000000099", personId, current);
  assert.notEqual(otherTenant?.sourceRevision, first.sourceRevision);
});

test("a missing, blank, invalid, or departed membership returns null", () => {
  assert.equal(supplyHouseholdMembership(tenantId, personId, { household_revision: 3, joined_on: "2026-10-04", left_on: null }), null);
  assert.equal(supplyHouseholdMembership(tenantId, personId, { ...current, household_id: "" }), null);
  assert.equal(supplyHouseholdMembership(tenantId, personId, { ...current, household_id: 3 }), null);
  assert.equal(supplyHouseholdMembership(tenantId, personId, { household_id: householdId, joined_on: "2026-10-04", left_on: null }), null);
  assert.equal(supplyHouseholdMembership(tenantId, personId, { ...current, household_revision: -1 }), null);
  assert.equal(supplyHouseholdMembership(tenantId, personId, { ...current, household_revision: 3.5 }), null);
  assert.equal(supplyHouseholdMembership(tenantId, personId, { ...current, joined_on: "2026-02-30" }), null);
  assert.equal(supplyHouseholdMembership(tenantId, personId, { ...current, joined_on: "10/04/2026" }), null);
  assert.equal(supplyHouseholdMembership(tenantId, personId, { ...current, left_on: "2026-10-05" }), null);
});
