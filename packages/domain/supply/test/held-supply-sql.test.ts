import assert from "node:assert/strict";
import { test } from "node:test";
import { HELD_SUPPLY_DRIVER_SQL, HELD_SUPPLY_STATE_SQL } from "../src/matching-held-publication-sql.ts";

const mutation = /\b(UPDATE|INSERT|DELETE)\b/;

test("item 1: held state SQL reads the clock, tenant, occurrence, and local date", () => {
  assert.match(HELD_SUPPLY_STATE_SQL, /clock_timestamp/);
  assert.match(HELD_SUPPLY_STATE_SQL, /seats\.tenant_id/);
  assert.match(HELD_SUPPLY_STATE_SQL, /occurrence_id=\$2/);
  assert.match(HELD_SUPPLY_STATE_SQL, /local_today/);
  assert.doesNotMatch(HELD_SUPPLY_STATE_SQL, mutation);
});

test("item 2: held driver SQL reads the profile and does not write or default a missionary flag", () => {
  assert.match(HELD_SUPPLY_DRIVER_SQL, /people_profile/);
  assert.match(HELD_SUPPLY_DRIVER_SQL, /full_time_missionary/);
  assert.match(HELD_SUPPLY_DRIVER_SQL, /person_id=\$2/);
  assert.doesNotMatch(HELD_SUPPLY_DRIVER_SQL, mutation);
  assert.equal(HELD_SUPPLY_DRIVER_SQL.includes("false"), false);
});

test("item 3: both reads are tenant-scoped and do not name a provider, a phone, or a schema change", () => {
  for (const sql of [HELD_SUPPLY_STATE_SQL, HELD_SUPPLY_DRIVER_SQL]) {
    assert.match(sql, /tenant_id=\$1/);
    assert.equal(sql.includes("Geoapify"), false);
    assert.equal(sql.includes("phone"), false);
    assert.equal(sql.includes("CREATE"), false);
  }
});

test("item 4: both reads select, and each names its own stored fact", () => {
  assert.match(HELD_SUPPLY_STATE_SQL, /SELECT/);
  assert.match(HELD_SUPPLY_DRIVER_SQL, /SELECT/);
  assert.match(HELD_SUPPLY_STATE_SQL, /transaction_isolation/);
  assert.match(HELD_SUPPLY_DRIVER_SQL, /account_state/);
});
