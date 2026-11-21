// Four finite constructor-context cases; no live matrix/provider/storage activation.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createTravelMatrix, type MatrixEntry, type TravelMatrixOptions } from "../src/matrix.ts";

const from = { placeId: "synthetic_a", revision: 3 }, to = { placeId: "synthetic_b", revision: 5 };
const bucket = "2026-10-11T12";
function options(): TravelMatrixOptions {
  return { now: "2026-10-11T11:00:00.000Z", provider: "geoapify", profile: "drive" };
}
function entry(): MatrixEntry {
  return { from: { ...from }, to: { ...to }, profile: "drive", departureBucket: bucket,
    result: { provider: "geoapify", product_version: "synthetic-context-v1", coordinate_revision: 3, profile: "drive",
      departure_bucket: bucket, generated_at: "2026-10-11T10:00:00.000Z", freshness_expires_at: "2026-10-11T13:00:00.000Z",
      storage_policy_id: "fictional-only", persistence_allowed: true, attribution: "fictional constructor fixture",
      result: { seconds: 61, measured: true } } };
}
function expectError(entries: readonly MatrixEntry[], selected: TravelMatrixOptions, message: string) {
  const before = structuredClone({ entries, selected });
  assert.throws(() => createTravelMatrix(entries, selected), { name: "Error", message });
  assert.deepEqual({ entries, selected }, before, "constructor must leave synthetic entries and options unchanged on refusal");
}

// what_bug_this_catches: coherent provider/profile/bucket/directed-revision context no longer yields its exact recorded lookup.
test("coherent synthetic Geoapify context produces exact directed lookup without mutation", t => {
  t.diagnostic(JSON.stringify({ runtime: process.version, versions: process.versions, platform: process.platform, arch: process.arch }));
  const entries = [entry()], selected = options(), before = structuredClone({ entries, selected });
  const matrix = createTravelMatrix(entries, selected);
  assert.deepEqual(matrix.lookup(from, to, bucket), { minutes: 2, quality: "exact", provider: "geoapify", departureBucket: bucket });
  assert.deepEqual({ provider: matrix.provider, profile: matrix.profile, transient: matrix.transient },
    { provider: "geoapify", profile: "drive", transient: false });
  assert.deepEqual({ entries, selected }, before);
});

// what_bug_this_catches: a foreign result provider mixes into a matrix or a geocoding-only source becomes routing.
test("foreign result provider and OpenCage matrix source receive literal current errors", () => {
  const foreign = entry(); foreign.result.provider = "google";
  expectError([foreign], options(), "entry 0: provider google does not match matrix provider geoapify; cells are never mixed");
  expectError([entry()], { ...options(), provider: "opencage" }, "opencage is a geocoding fallback only, never a matrix source");
});

// what_bug_this_catches: entry or result profile bypasses the options-bound matrix context.
test("entry profile and result profile each must match matrix options", () => {
  const entryProfile = entry(); entryProfile.profile = "walk";
  expectError([entryProfile], options(), "entry 0: profile does not match matrix profile drive; cells are never mixed");
  const resultProfile = entry(); resultProfile.result.profile = "walk";
  expectError([resultProfile], options(), "entry 0: profile does not match matrix profile drive; cells are never mixed");
});

// what_bug_this_catches: a result from a different declared hour is labeled as the entry's hour.
test("result departure bucket must match its entry bucket", () => {
  const wrongHour = entry(); wrongHour.result.departure_bucket = "2026-10-11T13";
  expectError([wrongHour], options(), "entry 0: result.departure_bucket does not match the entry bucket");
});
