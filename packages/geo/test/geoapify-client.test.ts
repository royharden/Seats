// Geoapify request/response mapping against a stubbed fetch. No network and no real key: the key
// below is an obviously fake value.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  GEOAPIFY_ATTRIBUTION,
  admitProviderRecord,
  buildMatrixRequest,
  createConfiguredGeocoder,
  createGeoapifyGeocoder,
  createTravelMatrix,
  fetchGeoapifyMatrix,
  lookupAddress,
  type GeoapifyFetch,
  type RecordedGeocodeFixture,
} from "../src/index.ts";

const FAKE_KEY = "fake-geoapify-key-0000";
const NOW = () => new Date("2026-12-05T18:00:00Z");
const fixture = JSON.parse(readFileSync(new URL("../fixtures/geocode-riverside.json", import.meta.url), "utf8")) as RecordedGeocodeFixture;

function stub(body: unknown, status = 200) {
  const calls: { url: string; init?: Parameters<GeoapifyFetch>[1] }[] = [];
  const fetch: GeoapifyFetch = async (url, init) => {
    calls.push({ url, init });
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  return { calls, fetch };
}

// what_bug_this_catches: a real provider runs without being selected, or a missing key is not refused.
test("selection: fixture by default; geoapify needs its key and never prints a value", async () => {
  const none = stub({});
  const byDefault = createConfiguredGeocoder({}, { fixture, fetch: none.fetch });
  assert.equal((await lookupAddress(byDefault, "Apt 3B, 112 Cedar Hollow Road, Riverside")).kind, "needs_confirm");
  assert.equal(none.calls.length, 0);
  assert.throws(() => createConfiguredGeocoder({ GEO_PROVIDER: "geoapify" }, { fixture }), /GEOAPIFY_API_KEY is required/);
  assert.throws(() => createConfiguredGeocoder({ GEO_PROVIDER: "other-provider", GEOAPIFY_API_KEY: FAKE_KEY }, { fixture }), (error: Error) =>
    /GEO_PROVIDER must be fixture or geoapify/.test(error.message) && !error.message.includes(FAKE_KEY) && !error.message.includes("other-provider"));
});

// what_bug_this_catches: the geocode URL, key parameter or the mapping into GeocodeCandidate is wrong.
test("geocode: one GET with the key as a query parameter, mapped into the existing result type", async () => {
  const http = stub({
    results: [
      { place_id: "gp-1", result_type: "building", housenumber: "12", street: "Sample Street", city: "Sampletown", postcode: "00000",
        formatted: "12 Sample Street, Sampletown", lat: 40.001, lon: -75.002, rank: { confidence: 0.95 } },
      { place_id: "gp-2", result_type: "street", street: "Sample Street", city: "Sampletown", lat: 40.01, lon: -75.01, rank: { confidence: 0.4 } },
      { place_id: "gp-3", result_type: "postcode", postcode: "00000", lat: 40.02, lon: -75.02, rank: { confidence: 0.3 } },
      { place_id: "gp-bad", result_type: "building", lat: "not a number", lon: -75 },
    ],
  });
  const port = createConfiguredGeocoder({ GEO_PROVIDER: "geoapify", GEOAPIFY_API_KEY: FAKE_KEY }, { fixture, fetch: http.fetch, now: NOW });
  const result = await port.geocode({ text: "12 Sample Street, Sampletown" });

  assert.equal(http.calls.length, 1);
  const url = new URL(http.calls[0]!.url);
  assert.equal(url.origin + url.pathname, "https://api.geoapify.com/v1/geocode/search");
  assert.deepEqual(Object.fromEntries(url.searchParams), { text: "12 Sample Street, Sampletown", format: "json", limit: "5", apiKey: FAKE_KEY });
  assert.equal(http.calls[0]!.init, undefined);

  assert.equal(result.provider, "geoapify");
  assert.equal(result.profile, "geocode");
  assert.equal(result.attribution, GEOAPIFY_ATTRIBUTION);
  assert.equal(result.generated_at, "2026-12-05T18:00:00.000Z");
  assert.equal(result.freshness_expires_at, "2026-12-12T18:00:00.000Z");
  assert.deepEqual(result.result.map((c) => [c.candidateId, c.matchKind]), [["gp-1", "address_point"], ["gp-2", "road_segment"], ["gp-3", "postal_code_centre"]]);
  assert.deepEqual(result.result[0], { candidateId: "gp-1", matchKind: "address_point", houseNumber: "12", street: "Sample Street", locality: "Sampletown",
    postcode: "00000", unit: null, formatted: "12 Sample Street, Sampletown", lat: 40.001, lon: -75.002, confidence: 0.95 });
  // Geoapify output may enter the Geoapify cache (storage gate, cache.ts).
  assert.equal(admitProviderRecord({ provider: result.provider, derived: true, destination: "geoapify_cache", use: "geocode", persistenceAllowed: result.persistence_allowed }).admitted, true);

  const classified = await lookupAddress(port, "12 Sample Street, Sampletown");
  assert.equal(classified.kind, "needs_confirm");
  assert.equal(classified.provenance?.attribution, GEOAPIFY_ATTRIBUTION);

  // A provider failure reports the status only, never the URL that holds the key.
  const failing = createGeoapifyGeocoder({ apiKey: FAKE_KEY, fetch: stub({}, 401).fetch });
  await assert.rejects(failing.geocode({ text: "x" }), (error: Error) => /HTTP 401/.test(error.message) && !error.message.includes(FAKE_KEY));
});

// what_bug_this_catches: the matrix request leaks ids, swaps lat/lon, or an unroutable leg becomes 0 minutes.
test("route matrix: one POST with the key as a query parameter, mapped into matrix entries", async () => {
  const request = buildMatrixRequest({ provider: "geoapify", profile: "drive", departureBucket: "2026-12-06T16",
    places: [{ placeId: "pl_home", lat: 40.1, lon: -75.1 }, { placeId: "pl_hall", lat: 40, lon: -75 }] });
  assert.equal(request.refused, false);
  if (request.refused) return;
  const http = stub({
    sources_to_targets: [
      [{ distance: 0, time: 0, source_index: 0, target_index: 0 }, { distance: 9000, time: 605, source_index: 0, target_index: 1 }],
      [{ distance: null, time: null, source_index: 1, target_index: 0 }, { distance: 0, time: 0, source_index: 1, target_index: 1 }],
    ],
  });
  const entries = await fetchGeoapifyMatrix({ apiKey: FAKE_KEY, fetch: http.fetch, now: NOW }, request.payload, new Map([["pl_home", 3], ["pl_hall", 1]]));

  assert.equal(http.calls.length, 1);
  const url = new URL(http.calls[0]!.url);
  assert.equal(url.origin + url.pathname, "https://api.geoapify.com/v1/routematrix");
  assert.deepEqual(Object.fromEntries(url.searchParams), { apiKey: FAKE_KEY });
  assert.equal(http.calls[0]!.init?.method, "POST");
  const points = [{ location: [-75.1, 40.1] }, { location: [-75, 40] }];
  assert.deepEqual(JSON.parse(http.calls[0]!.init!.body!), { mode: "drive", sources: points, targets: points });

  assert.equal(entries.length, 1);
  const entry = entries[0]!;
  assert.deepEqual([entry.from, entry.to], [{ placeId: "pl_home", revision: 3 }, { placeId: "pl_hall", revision: 1 }]);
  assert.equal(entry.result.provider, "geoapify");
  assert.equal(entry.result.attribution, GEOAPIFY_ATTRIBUTION);
  assert.deepEqual(entry.result.result, { seconds: 605, measured: true });

  const matrix = createTravelMatrix(entries, { now: "2026-12-05T18:30:00Z", provider: "geoapify", profile: "drive" });
  assert.deepEqual(matrix.lookup({ placeId: "pl_home", revision: 3 }, { placeId: "pl_hall", revision: 1 }, "2026-12-06T16"),
    { minutes: 11, quality: "exact", provider: "geoapify", departureBucket: "2026-12-06T16" });
  // The leg Geoapify could not route is unknown, not zero.
  assert.equal(matrix.lookup({ placeId: "pl_hall", revision: 1 }, { placeId: "pl_home", revision: 3 }, "2026-12-06T16").minutes, null);
});
