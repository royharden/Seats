// Eight grouped finite plain-object cases; no provider/service/parser/security policy effects.
import assert from "node:assert/strict";
import { test } from "node:test";
import { isWellFormedCandidate, type GeocodeCandidate } from "../src/place.ts";
import { classifyGeocodeResult } from "../src/geocode.ts";
import type { ProviderResult } from "../src/types.ts";

const options = { plausibleConfidence: 0.75 };
const provenance = { provider: "geoapify" as const, product_version: "synthetic-shape-v1", storage_policy_id: "fictional-only",
  persistence_allowed: false, attribution: "fictional candidate shape fixture", generated_at: "2026-10-11T10:00:00.000Z" };
function valid(): GeocodeCandidate {
  return { candidateId: "valid", matchKind: "address_point", houseNumber: "10", street: "Fictional Road", locality: "Synthetic",
    postcode: "00000", lat: 1.25, lon: 2.5, confidence: 0.8 };
}
function badBase(): GeocodeCandidate { return { ...valid(), candidateId: "malformed", confidence: 0.99 }; }
function result(candidates: readonly GeocodeCandidate[]): ProviderResult<readonly GeocodeCandidate[]> {
  return { ...provenance, coordinate_revision: 7, profile: "geocode", departure_bucket: null,
    freshness_expires_at: "2026-10-12T10:00:00.000Z", result: candidates };
}
const validStored = { candidateId: "valid", matchKind: "address_point", precision: "exact_address",
  mapPositionLabel: "10 Fictional Road, Synthetic", point: { lat: 1.25, lon: 2.5 } };
const onlyValid = { kind: "needs_confirm", candidates: [validStored], matchable: false, assignmentImplied: false, provenance };
function assertInvalidDropped(bad: GeocodeCandidate) {
  const input = result([bad, valid()]), snapshot = structuredClone(input);
  assert.equal(isWellFormedCandidate(bad), false);
  assert.deepEqual(classifyGeocodeResult(input, options), onlyValid);
  assert.deepEqual(input, snapshot, "validator and classifier must leave plain input data unchanged, including NaN");
}

// what_bug_this_catches: the validator rejects a well-formed control or classification implicitly confirms/assigns it.
test("valid control remains well formed and unconfirmed with exact provenance", t => {
  t.diagnostic(JSON.stringify({ runtime: process.version, versions: process.versions, platform: process.platform, arch: process.arch }));
  const candidate = valid(), input = result([candidate]), snapshot = structuredClone(input);
  assert.equal(isWellFormedCandidate(candidate), true);
  assert.deepEqual(classifyGeocodeResult(input, options), onlyValid);
  assert.deepEqual(input, snapshot);
});

// what_bug_this_catches: high-confidence empty identity survives a missing validation guard.
test("empty candidateID is false and cannot survive alongside a valid candidate", () => {
  assertInvalidDropped({ ...badBase(), candidateId: "" });
});

// what_bug_this_catches: unsupported provider match kind is repaired or stored despite high confidence.
test("unsupported matchKind is false and dropped, never repaired", () => {
  assertInvalidDropped({ ...badBase(), matchKind: "unsupported" as GeocodeCandidate["matchKind"] });
});

// what_bug_this_catches: malformed confidence values validate or high over-one/infinite values outrank valid data.
test("negative over-one NaN and infinite confidence values are false and excluded", () => {
  for (const confidence of [-0.1, 1.1, NaN, Infinity, -Infinity]) assertInvalidDropped({ ...badBase(), confidence });
});

// what_bug_this_catches: out-of-range or nonfinite latitude becomes a stored high-confidence pickup.
test("invalid latitude group is false and excluded at exact validCoordinate bounds", () => {
  for (const lat of [90.000001, -90.000001, NaN, Infinity, -Infinity]) assertInvalidDropped({ ...badBase(), lat });
});

// what_bug_this_catches: out-of-range or nonfinite longitude becomes a stored high-confidence pickup.
test("invalid longitude group is false and excluded at exact validCoordinate bounds", () => {
  for (const lon of [180.000001, -180.000001, NaN, Infinity, -Infinity]) assertInvalidDropped({ ...badBase(), lon });
});

// what_bug_this_catches: inclusive legal endpoint limits are accidentally tightened or coordinates are clamped.
test("valid latitude+/-90 longitude+/-180 corners are accepted unchanged", () => {
  for (const lat of [-90, 90]) for (const lon of [-180, 180]) {
    const candidate = { ...valid(), candidateId: "edge", lat, lon }, input = result([candidate]), snapshot = structuredClone(input);
    assert.equal(isWellFormedCandidate(candidate), true);
    assert.deepEqual(classifyGeocodeResult(input, options), { kind: "needs_confirm",
      candidates: [{ candidateId: "edge", matchKind: "address_point", precision: "exact_address", mapPositionLabel: "10 Fictional Road, Synthetic", point: { lat, lon } }],
      matchable: false, assignmentImplied: false, provenance });
    assert.deepEqual(input, snapshot);
  }
});

// what_bug_this_catches: high-confidence malformed-only results produce a candidate/pick instead of a no-clear draft.
test("empty survivor set remains needs-checking and never matchable or assigned", () => {
  const emptyID = { ...badBase(), candidateId: "" }, unsupported = { ...badBase(), matchKind: "unsupported" as GeocodeCandidate["matchKind"] };
  const input = result([emptyID, unsupported]), snapshot = structuredClone(input);
  assert.equal(isWellFormedCandidate(emptyID), false); assert.equal(isWellFormedCandidate(unsupported), false);
  assert.deepEqual(classifyGeocodeResult(input, options), { kind: "needs_checking", reason: "no_clear_match", label: "Location needs checking",
    candidates: [], matchable: false, assignmentImplied: false, provenance });
  assert.deepEqual(input, snapshot);
});
