// CURRENT ENGINEERING SEMANTICS ONLY — NOT adopted product tie/priority policy.
// Three fixed synthetic comparator diagnostics, not real routing/time/vendor/storage qualification.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createTravelMatrix, type MatrixEntry, type TravelMatrixOptions } from "../src/matrix.ts";

const from = { placeId: "synthetic_a", revision: 3 }, to = { placeId: "synthetic_b", revision: 5 };
function entry(hour: string, seconds: number, expires: string): MatrixEntry {
  return { from: { ...from }, to: { ...to }, profile: "drive", departureBucket: hour,
    result: { provider: "geoapify", product_version: "synthetic-selection-v1", coordinate_revision: 3, profile: "drive",
      departure_bucket: hour, generated_at: "2026-10-11T08:00:00.000Z", freshness_expires_at: expires,
      storage_policy_id: "fictional-only", persistence_allowed: true, attribution: "fictional comparator fixture",
      result: { seconds, measured: true } } };
}
function choose(entries: MatrixEntry[]) {
  const selected: TravelMatrixOptions = { now: "2026-10-11T12:00:00.000Z", provider: "geoapify", profile: "drive" };
  const before = structuredClone({ entries, selected });
  const result = createTravelMatrix(entries, selected).lookup(from, to, "2026-10-11T12");
  assert.deepEqual({ entries, selected }, before);
  return result;
}

// what_bug_this_catches: CURRENT source freshness priority is reversed or nearest stale wins over a farther fresh cell.
test("CURRENT ENGINEERING SEMANTICS: fresh alternative wins over nearer stale", t => {
  t.diagnostic(JSON.stringify({ runtime: process.version, versions: process.versions, platform: process.platform, arch: process.arch }));
  assert.deepEqual(choose([
    entry("2026-10-11T11", 60, "2026-10-11T11:59:59.999Z"),
    entry("2026-10-11T09", 420, "2026-10-11T13:00:00.000Z"),
  ]), { minutes: 7, quality: "different_hour", provider: "geoapify", departureBucket: "2026-10-11T09" });
});

// what_bug_this_catches: CURRENT source nearest-hour choice is replaced by input order for equally fresh candidates.
test("CURRENT ENGINEERING SEMANTICS: two fresh unequal distances choose nearest", () => {
  assert.deepEqual(choose([
    entry("2026-10-11T09", 420, "2026-10-11T13:00:00.000Z"),
    entry("2026-10-11T11", 180, "2026-10-11T13:00:00.000Z"),
  ]), { minutes: 3, quality: "different_hour", provider: "geoapify", departureBucket: "2026-10-11T11" });
});

// what_bug_this_catches: CURRENT source equal-distance tie chooses later/input-first instead of earlier-hour record.
test("CURRENT ENGINEERING SEMANTICS: two fresh equal distances choose earlier", () => {
  assert.deepEqual(choose([
    entry("2026-10-11T13", 300, "2026-10-11T13:00:00.000Z"),
    entry("2026-10-11T11", 180, "2026-10-11T13:00:00.000Z"),
  ]), { minutes: 3, quality: "different_hour", provider: "geoapify", departureBucket: "2026-10-11T11" });
});
