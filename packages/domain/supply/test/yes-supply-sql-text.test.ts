import assert from "node:assert/strict";
import { test } from "node:test";
import { YES_SUPPLY_SQL } from "../src/matching-supply.ts";

const mutation = /\b(UPDATE|INSERT|DELETE)\b/;

test("item 1: the yes-supply read formats earliest leave as HH24:MI", () => {
  assert.match(YES_SUPPLY_SQL, /to_char\(o\.earliest_leave, 'HH24:MI'\) AS earliest_leave/);
});

test("item 2: the yes-supply read reports whether the driver is a member", () => {
  assert.match(
    YES_SUPPLY_SQL,
    /EXISTS \(SELECT 1 FROM membership m WHERE m\.tenant_id = o\.tenant_id AND m\.person_id = o\.driver_person_id\) AS member_present/,
  );
});

test("item 3: the yes-supply read aggregates occupancy declared by each leg", () => {
  assert.match(YES_SUPPLY_SQL, /jsonb_object_agg/);
  assert.match(YES_SUPPLY_SQL, /occupancy_declared_by/);
});

test("item 4: the yes-supply read is confirmed offers for one occurrence and does not write", () => {
  assert.match(YES_SUPPLY_SQL, /WHERE o\.tenant_id = \$1::uuid AND o\.occurrence_id = \$2::uuid AND o\.status = 'confirmed'/);
  assert.doesNotMatch(YES_SUPPLY_SQL, mutation);
});
