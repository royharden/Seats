import assert from "node:assert/strict";
import { test } from "node:test";
import { OFFER_FACTS_SQL } from "../src/offer-facts.ts";

const mutation = /\b(UPDATE|INSERT|DELETE|CREATE)\b/;

test("item 1: the current-facts read names the household, the birth date, and the account state", () => {
  assert.match(OFFER_FACTS_SQL, /\/\* supply:current-facts \*\//);
  assert.match(OFFER_FACTS_SQL, /h\.household_id::text/);
  assert.match(OFFER_FACTS_SQL, /p\.birth_date::text/);
  assert.match(OFFER_FACTS_SQL, /p\.account_state/);
});

test("item 2: the current-facts read requires member and the session tenant and actor", () => {
  assert.match(OFFER_FACTS_SQL, /'member'=ANY\(m\.capabilities\)/);
  assert.match(OFFER_FACTS_SQL, /current_setting\('seats\.tenant_id',true\)/);
  assert.match(OFFER_FACTS_SQL, /current_setting\('seats\.actor_id',true\)/);
});

test("item 3: the current-facts read keeps the current household and a live phone", () => {
  assert.match(OFFER_FACTS_SQL, /hm\.left_on IS NULL AND hm\.joined_on <= \$3::date/);
  assert.match(OFFER_FACTS_SQL, /cp\.kind='phone'/);
  assert.match(OFFER_FACTS_SQL, /cp\.state IN \('verified','unverified'\)/);
});

test("item 4: the current-facts read binds the tenant and person and does not write", () => {
  assert.match(OFFER_FACTS_SQL, /m\.tenant_id=\$1::uuid AND m\.person_id=\$2::uuid/);
  assert.doesNotMatch(OFFER_FACTS_SQL, mutation);
});
