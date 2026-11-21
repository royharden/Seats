import assert from "node:assert/strict";
import { test } from "node:test";
import type { PersonFacts } from "../src/placeholders.ts";
import { missingSetupSteps, type DriverSetup, type VehicleRecord } from "../src/rules.ts";

function setup(extra: Partial<DriverSetup> = {}): DriverSetup {
  return {
    personId: "p", volunteering: "driving", licenseAttested: true, tier: "every_week",
    restSwitch: false, drivingVehicleId: "v", defaultStartPoint: null, defaultEarliestLeave: null, ...extra,
  };
}
function vehicle(extra: Partial<VehicleRecord> = {}): VehicleRecord {
  return {
    vehicleId: "v", householdId: "h", declaredBy: "p", label: "Fictional sedan",
    seatCount: 5, restraintPositions: 2, retired: false, revision: 1, ...extra,
  };
}
function facts(extra: Partial<PersonFacts> = {}): PersonFacts {
  return {
    personId: "p", householdId: "h", birthDate: "1990-01-01", fullTimeMissionary: false,
    messageLanguage: "en", restraintNeed: "none", ...extra,
  };
}

test("a blank setup names the five steps in order, and a complete setup names none", () => {
  assert.deepEqual(missingSetupSteps(null, null, facts({ messageLanguage: null })),
    ["license_attestation", "vehicle", "restraint_count", "tier", "language"]);
  assert.deepEqual(missingSetupSteps(setup(), vehicle(), facts()), []);
});

test("a retired vehicle misses the car and the restraint count; a null restraint count misses only the count", () => {
  assert.deepEqual(missingSetupSteps(setup(), vehicle({ retired: true }), facts()), ["vehicle", "restraint_count"]);
  assert.deepEqual(missingSetupSteps(setup(), vehicle({ restraintPositions: null }), facts()), ["restraint_count"]);
});

test("each single gap is the only miss when the other facts are complete", () => {
  assert.deepEqual(missingSetupSteps(setup({ licenseAttested: false }), vehicle(), facts()), ["license_attestation"]);
  assert.deepEqual(missingSetupSteps(setup({ tier: null }), vehicle(), facts()), ["tier"]);
  assert.deepEqual(missingSetupSteps(setup(), vehicle(), facts({ messageLanguage: null })), ["language"]);
});
