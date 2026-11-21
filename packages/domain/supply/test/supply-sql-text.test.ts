import assert from "node:assert/strict";
import { test } from "node:test";
import { SUPPLY_ACCEPTED_RECEIPT_SQL, SUPPLY_PEOPLE_SQL, SUPPLY_SNAPSHOT_SQL } from "../src/matching-supply-sql.ts";

const mutation = /\b(UPDATE|INSERT|DELETE|CREATE)\b/;

test("item 1: the snapshot read names the Sunday, the tenant setting, the isolation, and both ids", () => {
  assert.match(SUPPLY_SNAPSHOT_SQL, /o\.local_date::text AS sunday/);
  assert.match(SUPPLY_SNAPSHOT_SQL, /current_setting\('seats\.tenant_id', true\)/);
  assert.match(SUPPLY_SNAPSHOT_SQL, /current_setting\('transaction_isolation'\)/);
  assert.match(SUPPLY_SNAPSHOT_SQL, /o\.tenant_id = \$1::uuid AND o\.occurrence_id = \$2::uuid/);
});

test("item 2: the people read keeps declared order and current household membership", () => {
  assert.match(SUPPLY_PEOPLE_SQL, /unnest\(\$2::uuid\[\]\) WITH ORDINALITY/);
  assert.match(SUPPLY_PEOPLE_SQL, /people_profile/);
  assert.match(SUPPLY_PEOPLE_SQL, /hm\.left_on IS NULL/);
  assert.match(SUPPLY_PEOPLE_SQL, /FROM membership m/);
  assert.match(SUPPLY_PEOPLE_SQL, /supply_driver_setup/);
  assert.match(SUPPLY_PEOPLE_SQL, /ORDER BY q\.position/);
});

test("item 3: the accepted receipt joins the outbox and binds the six command values", () => {
  assert.match(SUPPLY_ACCEPTED_RECEIPT_SQL, /command_receipt r JOIN domain_outbox b/);
  assert.match(SUPPLY_ACCEPTED_RECEIPT_SQL, /r\.result->>'family' = 'committed'/);
  assert.match(SUPPLY_ACCEPTED_RECEIPT_SQL, /b\.intent = 'supply\.offer_confirmed'/);
  assert.match(SUPPLY_ACCEPTED_RECEIPT_SQL, /r\.tenant_id = \$1::uuid/);
  assert.match(SUPPLY_ACCEPTED_RECEIPT_SQL, /r\.actor_id = \$2::uuid/);
  assert.match(SUPPLY_ACCEPTED_RECEIPT_SQL, /offerId' = \$3/);
  assert.match(SUPPLY_ACCEPTED_RECEIPT_SQL, /vehicleId' = \$4/);
  assert.match(SUPPLY_ACCEPTED_RECEIPT_SQL, /occurrence_id' = \$5/);
  assert.match(SUPPLY_ACCEPTED_RECEIPT_SQL, /\$6::jsonb/);
});

test("item 4: none of the three reads write or change a schema", () => {
  for (const sql of [SUPPLY_SNAPSHOT_SQL, SUPPLY_PEOPLE_SQL, SUPPLY_ACCEPTED_RECEIPT_SQL]) {
    assert.doesNotMatch(sql, mutation);
  }
});
