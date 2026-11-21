// Finite synthetic scoped-request API coverage; no network/provider/real-log authority.
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildMatrixRequest, requestLogRecord, type MatrixRequestInput } from "../src/requests.ts";

const options = { maxPlaces: 3 };
function places() {
  return [{ placeId: "synthetic_a", lat: 12.5, lon: -45.25 }, { placeId: "synthetic_b", lat: 0, lon: 0 },
    { placeId: "synthetic_c", lat: 90, lon: 180 }];
}
function input(): MatrixRequestInput {
  return { provider: "geoapify", profile: "drive", departureBucket: "2026-10-11T12", places: places() };
}
const fieldNames = ["departure_bucket", "places[].id", "places[].lat", "places[].lon", "profile"];
const expectedPayload = { profile: "drive", departure_bucket: "2026-10-11T12",
  places: [{ id: "synthetic_a", lat: 12.5, lon: -45.25 }, { id: "synthetic_b", lat: 0, lon: 0 }, { id: "synthetic_c", lat: 90, lon: 180 }] };
// Independent fixed SHA256 oracle over explicitly key-sorted canonical JSON, not the production hash helper.
const expectedDigest = "4cf826642c60986bded32afa04c6bb4904a9a99a59bef7e0dc262d0601f039ef";

// what_bug_this_catches: an explicit scoped cap rejects equality or allows a full-roster overflow.
test("explicit maxPlaces3 accepts exactly3 and refuses4 with exact shape", t => {
  t.diagnostic(JSON.stringify({ runtime: process.version, versions: process.versions, platform: process.platform, arch: process.arch }));
  assert.deepEqual(buildMatrixRequest(input(), options), { refused: false, payload: expectedPayload, fieldNames, digest: expectedDigest });
  const tooMany = { ...input(), places: [...places(), { placeId: "synthetic_d", lat: 1, lon: 1 }] };
  assert.deepEqual(buildMatrixRequest(tooMany, options), { refused: true, reason: "full_roster_refused", detail: "places exceeds the maximum of 3" });
});

// what_bug_this_catches: invalid caps silently fall back or allow fractional/nonfinite place limits.
test("configured cap below2 or noninteger is refused", () => {
  for (const maxPlaces of [-1, 0, 1, 1.5, 2.5, NaN, Infinity, -Infinity]) {
    assert.throws(() => buildMatrixRequest(input(), { maxPlaces }), /maxPlaces must be an integer of at least 2/);
  }
});

// what_bug_this_catches: repeated or nonpseudonymous ids leak ambiguous identity into a provider request.
test("duplicate pseudonyms and invalid pseudonym forms retain exact refusal shapes", () => {
  assert.deepEqual(buildMatrixRequest({ ...input(), places: [places()[0]!, { ...places()[1]!, placeId: "synthetic_a" }] }, options),
    { refused: true, reason: "duplicate_place", detail: "places[1].placeId" });
  for (const placeId of ["abc", "", "synthetic with spaces", "person_1234567"]) {
    assert.deepEqual(buildMatrixRequest({ ...input(), places: [{ ...places()[0]!, placeId }, ...places().slice(1)] }, options),
      { refused: true, reason: "place_id_not_pseudonymous", detail: "places[0].placeId" });
  }
});

// what_bug_this_catches: personal/unscoped top-level or nested fields pass through, or refused data is echoed in detail.
test("top and nested personal or unscoped fields are refused without raw values", () => {
  for (const [key, reason] of [["name", "personal_field_refused"], ["address", "personal_field_refused"], ["extra", "field_not_allowed"]] as const) {
    assert.deepEqual(buildMatrixRequest({ ...input(), [key]: "Fictional secret 12.5" }, options),
      { refused: true, reason, detail: `request.${key} is not a scoped field` });
    assert.deepEqual(buildMatrixRequest({ ...input(), places: [{ ...places()[0]!, [key]: "Fictional secret 12.5" }, ...places().slice(1)] }, options),
      { refused: true, reason, detail: `places[0].${key} is not a scoped field` });
  }
});

// what_bug_this_catches: legitimate coordinate extrema are excluded or silently clamped.
test("latitude +/-90 and longitude +/-180 are accepted unchanged", () => {
  for (const lat of [-90, 90]) for (const lon of [-180, 180]) {
    const result = buildMatrixRequest({ ...input(), places: [{ ...places()[0]!, lat, lon }, ...places().slice(1)] }, options);
    assert.equal(result.refused, false);
    if (result.refused) assert.fail("coordinate extrema must be accepted");
    assert.deepEqual(result.payload.places[0], { id: "synthetic_a", lat, lon });
  }
});

// what_bug_this_catches: out-of-range or nonfinite coordinates become provider payloads or zeros.
test("out-of-range and nonfinite coordinates are refused", () => {
  for (const [axis, invalid] of [["lat", [90.000001, -90.000001, NaN, Infinity, -Infinity]],
    ["lon", [180.000001, -180.000001, NaN, Infinity, -Infinity]]] as const) {
    for (const value of invalid) {
      assert.deepEqual(buildMatrixRequest({ ...input(), places: [{ ...places()[0]!, [axis]: value }, ...places().slice(1)] }, options),
        { refused: true, reason: "invalid_coordinate", detail: "places[0]" });
    }
  }
});

// what_bug_this_catches: log projection copies raw payload, or noncanonical hashing changes with key insertion order.
test("successful logs contain only fieldNames/digest and canonical payload has a fixed digest", () => {
  const request = buildMatrixRequest(input(), options);
  assert.equal(request.refused, false);
  if (request.refused) assert.fail("synthetic request must succeed");
  assert.deepEqual(request, { refused: false, payload: expectedPayload, fieldNames, digest: expectedDigest });
  const log = requestLogRecord(request);
  assert.deepEqual(log, { fieldNames, digest: expectedDigest });
  assert.doesNotMatch(JSON.stringify(log), /synthetic_[abc]|12\.5|-45\.25|payload|address/);
  // The generic log projection must also ignore a synthetic raw-address sentinel in its supplied payload.
  assert.deepEqual(requestLogRecord({ ...request, payload: { ...request.payload, address: "Fictional private address" } }), log);
  const reordered: MatrixRequestInput = { places: places().map(p => ({ lon: p.lon, placeId: p.placeId, lat: p.lat })),
    departureBucket: "2026-10-11T12", profile: "drive", provider: "geoapify" };
  assert.deepEqual(buildMatrixRequest(reordered, options), request);
});
