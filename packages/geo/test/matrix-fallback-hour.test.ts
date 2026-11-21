// Two finite single-alternate-hour fixtures; no multi-candidate selection/default-hour/ETA policy.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createTravelMatrix, type MatrixEntry, type TravelMatrixOptions } from "../src/matrix.ts";

const from = { placeId: "synthetic_a", revision: 3 }, to = { placeId: "synthetic_b", revision: 5 };
const requestedBucket = "2026-10-11T12";
function entry(): MatrixEntry {
  return { from: { ...from }, to: { ...to }, profile: "drive", departureBucket: "2026-10-11T13",
    result: { provider: "geoapify", product_version: "synthetic-fallback-v1", coordinate_revision: 3, profile: "drive",
      departure_bucket: "2026-10-11T13", generated_at: "2026-10-11T10:00:00.000Z", freshness_expires_at: "2026-10-11T12:00:00.000Z",
      storage_policy_id: "fictional-only", persistence_allowed: true, attribution: "fictional alternate-hour fixture",
      result: { seconds: 61, measured: true } } };
}

// what_bug_this_catches: another hour's fresh cell is labeled exact or rewritten to requested hour/zero minutes.
test("one fresh alternative returns full different-hour result with its actual stored bucket", t => {
  t.diagnostic(JSON.stringify({ runtime: process.version, versions: process.versions, platform: process.platform, arch: process.arch }));
  const entries = [entry()];
  const selected: TravelMatrixOptions = { now: "2026-10-11T11:59:59.999Z", provider: "geoapify", profile: "drive" };
  const before = structuredClone({ entries, selected });
  assert.deepEqual(createTravelMatrix(entries, selected).lookup(from, to, requestedBucket),
    { minutes: 2, quality: "different_hour", provider: "geoapify", departureBucket: "2026-10-11T13" });
  assert.deepEqual({ entries, selected }, before);
});

// what_bug_this_catches: an expired alternative loses its stale label, source bucket or recorded nonzero duration.
test("one stale alternative returns full stale result with recorded minutes and stored bucket", () => {
  const entries = [entry()];
  const selected: TravelMatrixOptions = { now: "2026-10-11T12:00:00.001Z", provider: "geoapify", profile: "drive" };
  const before = structuredClone({ entries, selected });
  assert.deepEqual(createTravelMatrix(entries, selected).lookup(from, to, requestedBucket),
    { minutes: 2, quality: "stale", provider: "geoapify", departureBucket: "2026-10-11T13" });
  assert.deepEqual({ entries, selected }, before);
});
