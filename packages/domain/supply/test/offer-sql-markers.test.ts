import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../src/offers.ts"), "utf8");

test("item 1: the context read names the tenant, the actor, and member capability", () => {
  assert.match(source, /\/\* supply:context \*\//);
  assert.match(source, /current_setting\('seats\.tenant_id',true\)/);
  assert.match(source, /current_setting\('seats\.actor_id',true\)/);
  assert.match(source, /'member'=ANY\(capabilities\)/);
});

test("item 2: the kind read selects occurrence kind for the tenant and occurrence", () => {
  assert.match(source, /\/\* supply:kind \*\/ SELECT kind FROM occurrence WHERE tenant_id=\$1::uuid AND occurrence_id=\$2::uuid/);
});

test("item 3: the own-offers read selects offer and vehicle ids as text", () => {
  assert.match(source, /\/\* supply:own-offers \*\//);
  assert.match(source, /o\.offer_id::text/);
  assert.match(source, /o\.vehicle_id::text/);
});

test("item 4: withdraw and release mark the offer withdrawn and empty the commitment", () => {
  assert.match(source, /\/\* supply:withdraw \*\/ UPDATE supply_offer SET status='withdrawn'/);
  assert.match(source, /\/\* supply:release-unpublished \*\/ UPDATE resource_commitment SET during='empty'::tstzrange/);
});
