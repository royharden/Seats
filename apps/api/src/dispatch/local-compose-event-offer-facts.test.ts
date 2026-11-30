/** RD-5: the synthetic matrix stored for a one-off event's offer is accepted by the real stored
 * timing parser for both legs, and refused when it does not end at the event's own destination.
 * Scripted rows shaped like the event timing read (stored-fixture-ports.ts) over the rows
 * migration 0070 writes; no database. */
import test from "node:test";
import assert from "node:assert/strict";
import { eventMatrixFor } from "./local-compose-event-offer-facts.ts";
import { planningConfigRevision, recordedMatrixDigest, type RecordedMatrixSource } from "../../../../packages/domain/dispatch/src/recorded-matrix-source.ts";
import { createStoredFixtureTimingDataParser } from "../../../../packages/domain/supply/src/stored-fixture-ports.ts";
import { createTravelMatrix, type MatrixEntry } from "../../../../packages/geo/src/matrix.ts";
import type { TimingScope } from "../../../../packages/domain/supply/src/offers.ts";

const TENANT = "11111111-1111-4111-8111-111111111111", EVENT = "22222222-2222-4222-8222-222222222222";
const DRIVER = "33333333-3333-4333-8333-333333333333", VEHICLE = "44444444-4444-4444-8444-444444444444";
const HOUSEHOLD = "55555555-5555-4555-8555-555555555555", DIGEST = "a".repeat(64);
const SOURCE = { fixtureRef: "local-compose-stack-v1", authorityRef: "local-compose-stack-authority-v1", sourceRevision: 1 };
const CONFIG = "local-compose-event-config-v1";

function stored(venue: string, revision: number) {
  const { source, origin } = eventMatrixFor(EVENT, "2026-11-29", venue, revision);
  const entries = JSON.parse(JSON.stringify(source.matrixEntries)) as MatrixEntry[];
  const matrix: RecordedMatrixSource = { ...source, matrixEntries: entries };
  return { matrix, origin, digest: recordedMatrixDigest(matrix), effective: planningConfigRevision(CONFIG, matrix) };
}

function row(leg: "outbound" | "return", departureAt: string, departureLocal: string, m: ReturnType<typeof stored>, factVenue: { id: string; revision: number }) {
  const ends = leg === "outbound"
    ? { origin_place_id: m.origin, origin_place_revision: 1, destination_place_id: factVenue.id, destination_place_revision: factVenue.revision }
    : { origin_place_id: factVenue.id, origin_place_revision: factVenue.revision, destination_place_id: m.origin, destination_place_revision: 1 };
  const departure = Date.parse(departureAt);
  return {
    tenant_id: TENANT, occurrence_id: EVENT, driver_person_id: DRIVER, vehicle_id: VEHICLE, leg,
    fact_id: leg === "outbound" ? "66666666-6666-4666-8666-666666666666" : "77777777-7777-4777-8777-777777777777",
    ...SOURCE, fixture_ref: SOURCE.fixtureRef, authority_ref: SOURCE.authorityRef, source_revision: 1,
    occurrence_revision: 1, actual_revision: 1, source_input_version: 1, actual_input_version: 1, context_source_input_version: 1,
    config_revision: CONFIG, actual_config_revision: CONFIG, config_authority_ref: SOURCE.authorityRef, actual_config_authority_ref: SOURCE.authorityRef,
    effective_config_revision: m.effective, matrix_revision: m.matrix.matrixRevision, actual_matrix_revision: m.matrix.matrixRevision,
    matrix_digest: m.digest, recorded_matrix_digest: m.digest, matrix_source_authority_ref: SOURCE.authorityRef, actual_matrix_authority_ref: SOURCE.authorityRef,
    occurrence_date: "2026-11-29", timezone: "America/New_York", event_preview_digest: DIGEST, status: "scheduled", kind: "one_off", held: false,
    matrix_provenance: "synthetic_external_estimate",
    household_revision: 1, actual_household_revision: 1, household_id: HOUSEHOLD, actual_household_id: HOUSEHOLD,
    vehicle_revision: 1, actual_vehicle_revision: 1, setup_updated_at: "2026-11-28 18:00:00+00", actual_setup_updated_at: "2026-11-28 18:00:00+00",
    start_point: "12 Fictional Court", earliest_leave: "16:30", departure_date: "2026-11-29", departure_local: departureLocal,
    ...ends, venue_place_id: m.matrix.venuePlaceId, venue_place_revision: m.matrix.venuePlaceRevision,
    matrix_profile: "drive", matrix_entries: m.matrix.matrixEntries,
    departure_at: departureAt, reservation_from: departureAt, reservation_to: new Date(departure + 50 * 60_000).toISOString(),
    approach_minutes: 0, return_minutes: 20, buffer_minutes: 10, provenance_kind: "synthetic_fixture", provenance_ref: "local-compose-event-offer",
    persistence_allowed: true, generated_at: "2026-11-28T18:00:00.000Z", freshness_expires_at: "2026-12-05T18:00:00.000Z", database_now: "2026-11-28T18:01:00.000Z",
  };
}

const parse = createStoredFixtureTimingDataParser({ ...SOURCE, matrixIdentity: { recordedMatrixDigest, planningConfigRevision } });
const scope = (legs: ("outbound" | "return")[]): TimingScope => ({ eventPreviewDigest: DIGEST, tenantId: TENANT, occurrenceId: EVENT,
  occurrenceRevision: 1, inputVersion: 1, driverId: DRIVER, vehicleId: VEHICLE, legs, startPoint: "12 Fictional Court", earliestLeave: "16:30" });

test("the event matrix is accepted for both legs at the event's own destination", () => {
  const m = stored("ridge-hall-1", 3);
  const venue = { id: "ridge-hall-1", revision: 3 };
  // 16:30 and 20:00 on 29 Nov in New York are 21:30 and 01:00 (next day) UTC.
  const result = parse(scope(["outbound", "return"]), [row("outbound", "2026-11-29T21:30:00.000Z", "16:30:00", m, venue),
    row("return", "2026-11-30T01:00:00.000Z", "20:00:00", m, venue)]);
  assert.ok(result, "parser accepts the stored event timing");
  assert.deepEqual(result.windows.map((w) => w.leg), ["outbound", "return"]);
  assert.equal(m.matrix.venuePlaceId, "ridge-hall-1");
  assert.equal(m.matrix.venuePlaceRevision, 3);
});

test("a fact that does not end at the matrix venue is refused", () => {
  const m = stored("ridge-hall-1", 3);
  assert.equal(parse(scope(["outbound"]), [row("outbound", "2026-11-29T21:30:00.000Z", "16:30:00", m, { id: "other-hall-1", revision: 3 })]), null);
  assert.equal(parse(scope(["outbound"]), [row("outbound", "2026-11-29T21:30:00.000Z", "16:30:00", m, { id: "ridge-hall-1", revision: 2 })]), null);
});

test("the matrix depends only on the event and its destination revision", () => {
  assert.equal(stored("ridge-hall-1", 3).digest, stored("ridge-hall-1", 3).digest);
  assert.notEqual(stored("ridge-hall-1", 3).digest, stored("ridge-hall-1", 4).digest);
  assert.notEqual(stored("ridge-hall-1", 3).matrix.matrixRevision, stored("ridge-hall-1", 4).matrix.matrixRevision);
});

test("the solver can time every pickup hop in both directions at the stored venue revision", () => {
  const { matrix, origin } = stored("ridge-hall-1", 3);
  const travel = createTravelMatrix(matrix.matrixEntries as MatrixEntry[], {
    now: "2026-11-29T20:00:00Z", provider: "geoapify", profile: "drive",
  });
  const start = { placeId: origin, revision: 1 };
  const pickup = { placeId: `lc-pickup-${EVENT.replaceAll("-", "")}`, revision: 1 };
  const venue = { placeId: "ridge-hall-1", revision: 3 };
  for (const [from, to, minutes] of [[start, pickup, 5], [pickup, venue, 15], [venue, pickup, 15], [pickup, start, 5]] as const) {
    assert.equal(travel.lookup(from, to, "2026-11-29T21").minutes, minutes);
  }
});
