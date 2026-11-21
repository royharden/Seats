// Five finite synthetic request-context cases; no provider permissions or activation claim.
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildMatrixRequest, type MatrixRequestInput } from "../src/requests.ts";

const options = { maxPlaces: 3 };
function input(): MatrixRequestInput {
  return { provider: "geoapify", profile: "drive", departureBucket: "2026-10-11T12",
    places: [{ placeId: "synthetic_a", lat: 1.25, lon: 2.5 }, { placeId: "synthetic_b", lat: 3.75, lon: 4.5 }] };
}
const success = { refused: false, payload: { profile: "drive", departure_bucket: "2026-10-11T12",
  places: [{ id: "synthetic_a", lat: 1.25, lon: 2.5 }, { id: "synthetic_b", lat: 3.75, lon: 4.5 }] },
  fieldNames: ["departure_bucket", "places[].id", "places[].lat", "places[].lon", "profile"], digest: "a809c81e35c9dc20ea82d6d2941e3ec70dbee067ad127af8bd4bd18d75e97583" };
function run(value: MatrixRequestInput) {
  const before = structuredClone(value), result = buildMatrixRequest(value, options);
  assert.deepEqual(value, before, "builder leaves synthetic input unchanged");
  return result;
}

// what_bug_this_catches: a declared routing-provider input is rejected or alters scoped payload/digest fields.
test("declared geoapify and google routing shapes produce complete scoped payloads", t => {
  t.diagnostic(JSON.stringify({ runtime: process.version, versions: process.versions, platform: process.platform, arch: process.arch }));
  for (const provider of ["geoapify", "google"] as const) assert.deepEqual(run({ ...input(), provider }), success);
});

// what_bug_this_catches: a geocoding-only provider becomes a matrix request after a routing guard is dropped.
test("OpenCage receives exact provider-not-routing refusal", () => {
  assert.deepEqual(run({ ...input(), provider: "opencage" }),
    { refused: true, reason: "provider_not_routing", detail: "the provider is a geocoding fallback only, never a matrix source" });
});

// what_bug_this_catches: malformed profile strings are coerced or enter a routing payload.
test("invalid profile strings retain exact invalid-profile reason and detail", () => {
  for (const profile of ["", "Drive", "drive1", "x".repeat(33)]) {
    assert.deepEqual(run({ ...input(), profile }), { refused: true, reason: "invalid_profile", detail: "profile" });
  }
});

// what_bug_this_catches: clearly nonmatching bucket formats pass, without imposing new civil-calendar/timezone rules.
test("clear bucket-format mismatches retain exact invalid-departure-bucket shape", () => {
  for (const departureBucket of ["", "2026-10-11", "2026-10-11T12:00", "2026/10/11T12", "2026-1-11T12"]) {
    assert.deepEqual(run({ ...input(), departureBucket }),
      { refused: true, reason: "invalid_departure_bucket", detail: "departureBucket" });
  }
});

// what_bug_this_catches: an empty place list is treated as a successful scoped request.
test("empty places produces exact no-places refusal", () => {
  assert.deepEqual(run({ ...input(), places: [] }), { refused: true, reason: "no_places", detail: "places" });
});
