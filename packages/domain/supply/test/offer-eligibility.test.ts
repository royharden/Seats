import assert from "node:assert/strict";
import { test } from "node:test";
import { offerReadiness, type OfferFacts } from "../src/offer-facts.ts";
import type { PersonFacts } from "../src/placeholders.ts";
import {
  carCanTakeParty, countSeats, driverIneligibility, parseRestraintCount, riderSeesPhone,
  type DriverSetup,
} from "../src/rules.ts";

const sunday = "2026-10-18";
const actorId = "20000000-0000-4000-8000-000000000001";
const vehicleId = "30000000-0000-4000-8000-000000000001";
const householdId = "60000000-0000-4000-8000-000000000001";

function person(extra: Partial<PersonFacts> = {}): PersonFacts {
  return {
    personId: actorId, householdId, birthDate: "1990-01-01", fullTimeMissionary: false,
    messageLanguage: "en", restraintNeed: "none", ...extra,
  };
}
function setup(extra: Partial<DriverSetup> = {}): DriverSetup {
  return {
    personId: actorId, volunteering: "driving", licenseAttested: true, tier: "every_week",
    restSwitch: false, drivingVehicleId: vehicleId, defaultStartPoint: null, defaultEarliestLeave: null, ...extra,
  };
}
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

test("driver ineligibility names each blocking fact and accepts an attested volunteering 18-year-old", () => {
  assert.deepEqual(driverIneligibility(
    person({ fullTimeMissionary: true, birthDate: "2010-01-01" }),
    setup({ licenseAttested: false, volunteering: "not_volunteering" }),
    sunday,
  ), ["full_time_missionary", "under_18", "license_not_attested", "not_volunteering"]);
  assert.deepEqual(driverIneligibility(person({ birthDate: "2008-10-18" }), setup(), sunday), []);
});

test("seat count keeps three rider seats, and an unknown restraint need is not a free position", () => {
  const named = countSeats({ seatCount: 5, restraintPositions: 2 }, [{ personId: "child", restraintNeed: "none" }]);
  assert.equal(named.riderSeats, 3);
  const unknown = countSeats({ seatCount: 5, restraintPositions: 2 }, [{ personId: "child", restraintNeed: null }]);
  assert.equal(unknown.freeRestraintPositions, null);
  const seats = { riderSeats: 3, freeRestraintPositions: null, unnamedRideAlongs: 0, restraintsDeclared: false };
  assert.equal(carCanTakeParty(seats, { people: 4, restraints: 0 }), false);
  assert.equal(carCanTakeParty(seats, { people: 2, restraints: 0 }), true);
  assert.equal(carCanTakeParty({ ...seats, freeRestraintPositions: 1, restraintsDeclared: true }, { people: 1, restraints: 2 }), false);
});

test("restraint count accepts zero and rejects a non-integer; phone shows only that Sunday", () => {
  assert.equal(parseRestraintCount(1.5).ok, false);
  assert.equal(parseRestraintCount("0").ok, false);
  assert.deepEqual(parseRestraintCount(0), { ok: true, value: 0 });
  assert.equal(riderSeesPhone(true, sunday, sunday), true);
  assert.equal(riderSeesPhone(false, sunday, sunday), false);
  assert.equal(riderSeesPhone(true, sunday, "2026-10-19"), false);
});

test("offer readiness refuses an unclaimed account, a missing birth date, and a barred driver", () => {
  assert.equal(offerReadiness(readyFacts({ account_state: "unclaimed" }), sunday, actorId), "forbidden");
  assert.equal(offerReadiness(readyFacts({ birth_date: null }), sunday, actorId), "missing_fact");
  assert.equal(offerReadiness(readyFacts({ birth_date: "2010-01-01" }), sunday, actorId), "known_policy_denial");
  assert.equal(offerReadiness(readyFacts({ full_time_missionary: true }), sunday, actorId), "known_policy_denial");
  assert.equal(offerReadiness(readyFacts(), sunday, actorId), "ready");
});
