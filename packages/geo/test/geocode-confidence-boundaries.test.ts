// Six finite synthetic classification cases; no geocoder/provider/service/network calls.
import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyGeocodeResult } from "../src/geocode.ts";
import type { GeocodeCandidate, StoredCandidate } from "../src/place.ts";
import type { ProviderResult } from "../src/types.ts";

const provenance = { provider: "geoapify" as const, product_version: "synthetic-geocode-v1",
  storage_policy_id: "fictional-no-permission-claim", persistence_allowed: false,
  attribution: "fictional confidence fixture", generated_at: "2026-10-11T10:00:00.000Z" };
function candidate(candidateId: string, confidence: number): GeocodeCandidate {
  return { candidateId, confidence, matchKind: "address_point", houseNumber: "10", street: "Fictional Road",
    locality: "Synthetic", postcode: "00000", lat: 1.25, lon: 2.5 };
}
function result(candidates: readonly GeocodeCandidate[]): ProviderResult<readonly GeocodeCandidate[]> {
  return { ...provenance, coordinate_revision: 7, profile: "geocode", departure_bucket: null,
    freshness_expires_at: "2026-10-12T10:00:00.000Z", result: candidates };
}
// Literal stored-candidate oracle, independent of production storeCandidate/precision helpers.
function stored(candidateId: string): StoredCandidate {
  return { candidateId, matchKind: "address_point", precision: "exact_address",
    mapPositionLabel: "10 Fictional Road, Synthetic", point: { lat: 1.25, lon: 2.5 } };
}

// what_bug_this_catches: a candidate below explicit cutoff survives or a zero-survivor draft becomes matchable/assigned.
test("just below explicit 0.75 yields complete needs-checking no-clear-match shape", t => {
  t.diagnostic(JSON.stringify({ runtime: process.version, versions: process.versions, platform: process.platform, arch: process.arch }));
  assert.deepEqual(classifyGeocodeResult(result([candidate("below", 0.749999)]), { plausibleConfidence: 0.75 }),
    { kind: "needs_checking", reason: "no_clear_match", label: "Location needs checking", candidates: [],
      matchable: false, assignmentImplied: false, provenance });
});

// what_bug_this_catches: >= becomes > and an exactly-threshold candidate disappears.
test("equality at explicit 0.75 keeps one candidate but still needs confirmation", () => {
  assert.deepEqual(classifyGeocodeResult(result([candidate("equal", 0.75)]), { plausibleConfidence: 0.75 }),
    { kind: "needs_confirm", candidates: [stored("equal")], matchable: false, assignmentImplied: false, provenance });
});

// what_bug_this_catches: confidence above cutoff automatically confirms or loses declared synthetic provenance.
test("just above explicit 0.75 keeps one unconfirmed candidate", () => {
  assert.deepEqual(classifyGeocodeResult(result([candidate("above", 0.750001)]), { plausibleConfidence: 0.75 }),
    { kind: "needs_confirm", candidates: [stored("above")], matchable: false, assignmentImplied: false, provenance });
});

// what_bug_this_catches: mixed candidates retain a below-threshold result, lose equality or fail descending-confidence order.
test("multiple survivors are sorted descending and require a pick, never an assignment", () => {
  const mixed = [candidate("equal", 0.75), candidate("below", 0.749999), candidate("above", 0.750001)];
  assert.deepEqual(classifyGeocodeResult(result(mixed), { plausibleConfidence: 0.75 }),
    { kind: "needs_pick", candidates: [stored("above"), stored("equal")], matchable: false, assignmentImplied: false, provenance });
});

// what_bug_this_catches: invalid explicit thresholds silently fall back or permit nonfinite/negative confidence policy.
test("invalid zero negative over-one and nonfinite thresholds are refused in one bounded table", () => {
  for (const plausibleConfidence of [0, -0.1, 1.000001, NaN, Infinity, -Infinity]) {
    assert.throws(() => classifyGeocodeResult(result([candidate("valid", 0.75)]), { plausibleConfidence }),
      /plausibleConfidence must be in \(0, 1\]/);
  }
});

// what_bug_this_catches: maximum permitted threshold1 is rejected or includes a candidate just below1.
test("exact threshold1 is accepted and only exact confidence1 survives", () => {
  assert.deepEqual(classifyGeocodeResult(result([candidate("almost-one", 0.999999), candidate("one", 1)]), { plausibleConfidence: 1 }),
    { kind: "needs_confirm", candidates: [stored("one")], matchable: false, assignmentImplied: false, provenance });
});
