import assert from "node:assert/strict";
import { test } from "node:test";
import { offerReadiness, type OfferFacts } from "../src/offer-facts.ts";

const sunday = "2026-10-18";
const actorId = "20000000-0000-4000-8000-000000000001";
const vehicleId = "30000000-0000-4000-8000-000000000001";
const householdId = "60000000-0000-4000-8000-000000000001";

function readyFacts(extra: Partial<OfferFacts> = {}): OfferFacts {
  return {
    household_id: householdId, household_revision: 4, birth_date: "1990-01-01", full_time_missionary: false,
    missionary_recorded_by: actorId, missionary_recorded_at: "2026-10-01T12:00:00Z", account_state: "claimed",
    message_language: "en", volunteering: "driving", license_attested: true, tier: "every_week",
    driving_vehicle_id: vehicleId, vehicle_id: vehicleId, vehicle_label: "Fictional sedan",
    vehicle_household_id: householdId, seat_count: 5, restraint_positions: 0, vehicle_revision: 3,
    vehicle_retired: false, consent_state: null, ...extra,
  };
}

test("item 1: language, tier, volunteering, and license gaps are missing facts", () => {
  assert.equal(offerReadiness(readyFacts({ message_language: "fr" }), sunday, actorId), "missing_fact");
  assert.equal(offerReadiness(readyFacts({ message_language: null }), sunday, actorId), "missing_fact");
  assert.equal(offerReadiness(readyFacts({ tier: "weekly" }), sunday, actorId), "missing_fact");
  assert.equal(offerReadiness(readyFacts({ volunteering: "not_driving" }), sunday, actorId), "missing_fact");
  assert.equal(offerReadiness(readyFacts({ license_attested: false }), sunday, actorId), "missing_fact");
});

test("item 2: seat bounds fail, and four restraint positions in a five-seat car are ready", () => {
  assert.equal(offerReadiness(readyFacts({ seat_count: 1 }), sunday, actorId), "missing_fact");
  assert.equal(offerReadiness(readyFacts({ seat_count: 16 }), sunday, actorId), "missing_fact");
  assert.equal(offerReadiness(readyFacts({ seat_count: 5, restraint_positions: 5 }), sunday, actorId), "missing_fact");
  assert.equal(offerReadiness(readyFacts({ seat_count: 5, restraint_positions: 4 }), sunday, actorId), "ready");
});

test("item 3: custody mismatches are forbidden, and the Sunday age line stays exact", () => {
  const other = "70000000-0000-4000-8000-000000000099";
  assert.equal(offerReadiness(readyFacts({ vehicle_id: other }), sunday, actorId), "forbidden");
  assert.equal(offerReadiness(readyFacts(), sunday, actorId, other), "forbidden");
  assert.equal(offerReadiness(readyFacts({ vehicle_retired: true }), sunday, actorId), "forbidden");
  assert.equal(offerReadiness(readyFacts({ household_revision: -1 }), sunday, actorId), "forbidden");
  assert.equal(offerReadiness(readyFacts({ missionary_recorded_by: other }), sunday, actorId), "missing_fact");
  assert.equal(offerReadiness(readyFacts({ birth_date: "2008-10-18" }), sunday, actorId), "ready");
  assert.equal(offerReadiness(readyFacts({ birth_date: "2008-10-19" }), sunday, actorId), "known_policy_denial");
  assert.equal(offerReadiness(readyFacts({ consent_state: null }), sunday, actorId), "ready");
});
