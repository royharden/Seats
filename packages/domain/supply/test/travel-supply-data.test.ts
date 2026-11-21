import assert from "node:assert/strict";
import { test } from "node:test";
import type { OfferWindow } from "../src/offers.ts";
import { ownReservation, physicalEquipment, time, travel } from "../src/stored-supply-data.ts";

const personId = "10000000-0000-4000-8000-000000000001";
const tenantId = "20000000-0000-4000-8000-000000000001";
const now = time("2026-10-23T15:00:00Z");
const membership = {
  tenant_id: tenantId,
  person_id: personId,
  household_id: "household-1",
  household_revision: 2,
  joined_on: "2026-10-01",
  left_on: null,
  seat_occupying_equipment: 0,
  travel_needs: [{ code: "quiet", representable: true }],
};
const none = { restraint_state: "none", car_seat_need: "none", restraint_kind: null, restraint_supplied_by: null };
const qualified = {
  revision: "3",
  source_ref: "src",
  qualification: "accepted-configuration",
  revoked_at: null,
  effective_from: "2026-10-23T14:00:00Z",
  effective_to: "2026-10-23T16:00:00Z",
  recorded_at: "2026-10-23T14:30:00Z",
  vehicle_id: "veh-1",
  physical_revision: 4,
  restraint_positions: [{ positionId: "p1", fits: ["booster_seat"] }],
  supported_needs: ["quiet"],
};

test("travel returns the quiet ride-along, a rider booster, and null for a broken row", () => {
  const plain = travel({ ...membership, ...none });
  assert.ok(plain);
  assert.equal(plain.id, personId);
  assert.equal(plain.restraint, null);
  assert.ok(plain.householdMembership);
  assert.equal(plain.householdMembership.householdId, "household-1");
  assert.deepEqual(plain.travelNeeds, [{ code: "quiet", representable: true }]);
  const booster = travel({
    ...membership, restraint_state: "declared", car_seat_need: "needed",
    restraint_kind: "booster_seat", restraint_supplied_by: "rider",
  });
  assert.deepEqual(booster?.restraint, { kind: "booster_seat", suppliedBy: "rider" });
  assert.equal(travel({ ...membership, ...none, person_id: "" }), null);
  assert.equal(travel({ ...membership, ...none, travel_needs: [{ representable: true }] }), null);
  assert.equal(travel({
    ...membership, restraint_state: "declared", car_seat_need: "needed",
    restraint_kind: null, restraint_supplied_by: "rider",
  }), null);
  assert.equal(travel({ ...membership, ...none, left_on: "2026-10-02" }), null);
});

test("physical equipment returns the declared position and rejects a mismatched car", () => {
  assert.deepEqual(physicalEquipment(qualified, "veh-1", 4, 1, now), {
    restraintPositions: [{ positionId: "p1", fits: ["booster_seat"] }],
    supportedNeeds: ["quiet"],
  });
  assert.equal(physicalEquipment(qualified, "veh-1", 4, 2, now), null);
  assert.equal(physicalEquipment({
    ...qualified, restraint_positions: [{ positionId: "p1", fits: ["booster_seat"] }, { positionId: "p1", fits: ["booster_seat"] }],
  }, "veh-1", 4, 2, now), null);
  assert.equal(physicalEquipment({ ...qualified, qualification: "guess" }, "veh-1", 4, 1, now), null);
  assert.equal(physicalEquipment(qualified, "veh-1", 4, 1, time("2026-10-23T16:00:00Z")), null);
});

test("own reservation matches the covering interval and rejects a different kind or departure", () => {
  const window: OfferWindow = {
    leg: "outbound",
    from: "2026-10-23T14:00:00Z",
    to: "2026-10-23T16:00:00Z",
    recordedFact: {
      factId: "fact-1", sourceRevision: 1, matrixRevision: "1", matrixDigest: "digest",
      effectiveConfigRevision: "1", departureAt: "2026-10-23T14:30:00Z",
    },
    provenance: {
      kind: "synthetic_fixture", reference: "fixture", persistenceAllowed: false,
      approachMinutes: 0, returnMinutes: 0, bufferMinutes: 0,
    },
  };
  const row = {
    timing_fact_id: "fact-1",
    driver_kind: "driver", driver_id: personId, vehicle_kind: "vehicle", vehicle_id: "veh-1",
    driver_half_open: true, vehicle_half_open: true,
    driver_from: "2026-10-23T14:00:00Z", driver_to: "2026-10-23T16:00:00Z",
    vehicle_from: "2026-10-23T14:00:00Z", vehicle_to: "2026-10-23T16:00:00Z",
    departure_at: "2026-10-23T14:30:00Z",
    origin_place_id: "origin-hall", origin_place_revision: 1,
    destination_place_id: "destination-hall", destination_place_revision: 2,
    matrix_entries: [],
  };
  assert.equal(ownReservation(row, window, personId, "veh-1"), true);
  assert.equal(ownReservation({ ...row, driver_kind: "passenger" }, window, personId, "veh-1"), false);
  assert.equal(ownReservation({ ...row, departure_at: "2026-10-23T14:31:00Z" }, window, personId, "veh-1"), false);
});
