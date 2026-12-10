// P15B producer against a mock transport. No network and no real key: the key below is an
// obviously fake value, and the global fetch is replaced by one that fails the test if it is used.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createTravelMatrix, type GeoapifyFetch } from "../../../../packages/geo/src/index.ts";
import { recordedMatrixDigest } from "../../../../packages/domain/dispatch/src/recorded-matrix-source.ts";
import { buildProviderMatrix, ProviderMatrixUnavailable, type ProviderMatrixPlace } from "./provider-matrix-producer.ts";

const FAKE_KEY = "fake-geoapify-key-0000";
const NOW = () => new Date("2026-10-10T17:00:00Z");
const DEPARTURE = "2026-10-11T16:00:00Z";
const OPTIONS = { apiKey: FAKE_KEY, matrixRevision: "provider:test-occurrence:1", now: NOW };

// Fictional Riverside places, in the order start, pickup, venue.
const PLACES: ProviderMatrixPlace[] = [
  { placeId: "pl_drv_ana1", revision: 1, ownerKind: "driver_start", refId: "offer-1", point: { lat: 40.01, lon: -75.01 } },
  { placeId: "pl_leila01", revision: 2, ownerKind: "pickup", refId: "snapshot-1", point: { lat: 40.02, lon: -75.02 } },
  { placeId: "pl_church01", revision: 1, ownerKind: "venue", refId: "occurrence-1", point: { lat: 40.03, lon: -75.03 } },
];
// Seconds by [source][target]; start->pickup 610 and pickup->venue 900 as in packages/geo/fixtures/matrix-riverside.json.
const SECONDS = [[0, 610, 1260], [640, 0, 900], [1300, 960, 0]];

function transport(seconds: readonly (readonly (number | null)[])[] = SECONDS) {
  const calls: { url: string; body: unknown }[] = [];
  const fetch: GeoapifyFetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init?.body ?? "null") });
    return { ok: true, status: 200, json: async () => ({ sources_to_targets: seconds.map((row, source_index) =>
      row.map((time, target_index) => (time === null ? { source_index, target_index } : { source_index, target_index, time }))) }) };
  };
  return { calls, fetch };
}

test.before(() => { globalThis.fetch = (async () => { throw new Error("global fetch used"); }) as typeof globalThis.fetch; });

// what_bug_this_catches: the matrix is labelled synthetic, misses a leg, sends more than coordinates, or cannot be read back.
test("all stops confirmed: one provider_record matrix with every leg, built from coordinates only", async () => {
  const http = transport();
  const record = await buildProviderMatrix(PLACES, DEPARTURE, http.fetch, OPTIONS);
  assert.equal(http.calls.length, 1);
  assert.deepEqual(http.calls[0]!.body, { mode: "drive",
    sources: PLACES.map(place => ({ location: [place.point.lon, place.point.lat] })),
    targets: PLACES.map(place => ({ location: [place.point.lon, place.point.lat] })) });
  assert.equal(record.source.matrixProvenance, "provider_record");
  assert.equal(record.source.matrixEntries.length, 6);
  assert.deepEqual(record.venue, { placeId: "pl_church01", revision: 1 });
  assert.equal(record.digest, recordedMatrixDigest(JSON.parse(JSON.stringify(record.source))));
  const matrix = createTravelMatrix(record.source.matrixEntries, { now: "2026-10-10T18:00:00Z", provider: "geoapify", profile: "drive" });
  const leg = (from: number, to: number) => matrix.lookup(PLACES[from]!, PLACES[to]!, "2026-10-11T16");
  assert.deepEqual([leg(0, 1).minutes, leg(1, 2).minutes, leg(0, 2).minutes], [11, 15, 21]);
  assert.equal(leg(0, 1).quality, "exact");
  assert.ok(record.source.matrixEntries.every(entry => entry.result.result.measured && entry.result.attribution === record.attribution));
});

// what_bug_this_catches: a provider call is made, or a partial matrix is returned, when a stop is not confirmed or a leg is unroutable.
test("anything less than a full matrix is unavailable", async () => {
  const none = transport();
  await assert.rejects(buildProviderMatrix(PLACES.slice(0, 2), DEPARTURE, none.fetch, OPTIONS), ProviderMatrixUnavailable);
  await assert.rejects(buildProviderMatrix(PLACES.filter(place => place.ownerKind !== "pickup"), DEPARTURE, none.fetch, OPTIONS), ProviderMatrixUnavailable);
  assert.equal(none.calls.length, 0);
  const unroutable = transport([[0, 610, 1260], [640, 0, null], [1300, 960, 0]]);
  await assert.rejects(buildProviderMatrix(PLACES, DEPARTURE, unroutable.fetch, OPTIONS), /a leg is missing/);
  const failing: GeoapifyFetch = async () => ({ ok: false, status: 503, json: async () => ({}) });
  await assert.rejects(buildProviderMatrix(PLACES, DEPARTURE, failing, OPTIONS), (error: Error) =>
    error instanceof ProviderMatrixUnavailable && !error.message.includes(FAKE_KEY));
  await assert.rejects(buildProviderMatrix(PLACES, DEPARTURE, undefined as unknown as GeoapifyFetch, OPTIONS), /no transport was injected/);
});
