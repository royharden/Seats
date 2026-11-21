import test from "node:test";
import assert from "node:assert/strict";
import { compatible, resourceConflict } from "../src/solve.ts";
import type { DriverOffer, RouteCandidate } from "../src/types.ts";

const outbound = { from: "2026-10-18T13:00:00Z", to: "2026-10-18T14:00:00Z" };
const overlapsOut = { from: "2026-10-18T13:30:00Z", to: "2026-10-18T15:00:00Z" };
const adjacent = { from: "2026-10-18T14:00:00Z", to: "2026-10-18T15:00:00Z" };
const later = { from: "2026-10-18T17:00:00Z", to: "2026-10-18T18:00:00Z" };

function offer(
  offerId: string,
  driverId: string,
  vehicleId: string,
  direction: "outbound" | "return",
  commitmentWindow?: { from: string; to: string } | null,
): DriverOffer {
  return {
    offerId,
    driver: { id: driverId, sex: "female", birthDate: "1980-01-01", licenseAttested: true, fullTimeMissionary: false },
    vehicle: { vehicleId, declaredSeats: 5, restraintPositions: [], providedRestraints: [], supportedNeeds: [] },
    direction,
    origin: "at_venue",
    departureBucket: "2026-10-18T14",
    commitmentWindow,
    rideAlongs: [],
    tier: "ready",
    servedWorkload: 0,
    standingLegIds: [],
    householdId: null,
    twoCarsOptIn: false,
    conditions: {
      directionMatches: true,
      withinTimeWindow: true,
      driverAvailable: true,
      vehicleAvailable: true,
      membershipActive: true,
      requiredFacts: [],
    },
  };
}

function planOf(rows: readonly DriverOffer[]): { offers: Map<string, DriverOffer>; routes: Map<string, RouteCandidate> } {
  const offers = new Map(rows.map((row) => [row.offerId, row]));
  const routes = new Map<string, RouteCandidate>(rows.map((row, index) => [row.offerId, {
    candidateId: `candidate-${index}`,
    offerId: row.offerId,
    driverId: row.driver.id,
    direction: row.direction,
    legIds: [`leg-${index}`],
    status: "feasible",
    denialDimensions: [],
    totalMinutes: 0,
    baselineMinutes: 0,
    addedMinutes: 0,
    stopOffsets: [0],
    timingQuality: "exact",
  }]));
  return { offers, routes };
}

test("overlapping driver or vehicle intervals are rejected in either direction", () => {
  const driver = [
    offer("out", "driver-a", "car-a", "outbound", outbound),
    offer("back", "driver-a", "car-b", "return", overlapsOut),
  ];
  assert.equal(resourceConflict(driver[0]!, driver[1]!), true);
  assert.equal(compatible(planOf(driver).routes, planOf(driver).offers), false);
  const vehicle = [
    offer("one", "driver-a", "car-a", "outbound", outbound),
    offer("two", "driver-b", "car-a", "return", overlapsOut),
  ];
  assert.equal(resourceConflict(vehicle[0]!, vehicle[1]!), true);
  assert.equal(JSON.stringify(resourceConflict(driver[0]!, driver[1]!)).includes("foreign-ward"), false);
});

test("a shared endpoint is not an overlap, and a later return interval stays compatible", () => {
  const touch = [
    offer("out", "driver-a", "car-a", "outbound", outbound),
    offer("next", "driver-a", "car-a", "outbound", adjacent),
  ];
  assert.equal(compatible(planOf(touch).routes, planOf(touch).offers), true);
  const pair = [
    offer("out", "driver-a", "car-a", "outbound", outbound),
    offer("back", "driver-a", "car-a", "return", later),
  ];
  assert.equal(compatible(planOf(pair).routes, planOf(pair).offers), true);
});

test("a missing interval is not invented as free time or as a conflict", () => {
  const across = [offer("out", "driver-a", "car-a", "outbound"), offer("back", "driver-a", "car-a", "return")];
  assert.equal(resourceConflict(across[0]!, across[1]!), false);
  assert.equal(compatible(planOf(across).routes, planOf(across).offers), true);
  const same = [offer("one", "driver-a", "car-a", "outbound"), offer("two", "driver-a", "car-b", "outbound")];
  assert.equal(compatible(planOf(same).routes, planOf(same).offers), false);
  const broken = [
    offer("out", "driver-a", "car-a", "outbound", { from: "2026-10-18T14:00:00Z", to: "2026-10-18T14:00:00Z" }),
    offer("back", "driver-a", "car-a", "return", later),
  ];
  assert.equal(resourceConflict(broken[0]!, broken[1]!), false);
});
