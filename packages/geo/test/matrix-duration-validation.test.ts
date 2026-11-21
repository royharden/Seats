// Two finite plain-numeric duration cases using actual public constructor; no time/provider qualification.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createTravelMatrix, type MatrixEntry, type TravelMatrixOptions } from "../src/matrix.ts";

const from = { placeId: "synthetic_a", revision: 3 }, to = { placeId: "synthetic_b", revision: 5 };
const bucket = "2026-10-11T12";
function input(seconds: number) {
  const entries: MatrixEntry[] = [{ from: { ...from }, to: { ...to }, profile: "drive", departureBucket: bucket,
    result: { provider: "geoapify", product_version: "synthetic-duration-v1", coordinate_revision: 3, profile: "drive",
      departure_bucket: bucket, generated_at: "2026-10-11T10:00:00.000Z", freshness_expires_at: "2026-10-11T13:00:00.000Z",
      storage_policy_id: "fictional-only", persistence_allowed: true, attribution: "fictional duration fixture",
      result: { seconds, measured: true } } }];
  const selected: TravelMatrixOptions = { now: "2026-10-11T11:00:00.000Z", provider: "geoapify", profile: "drive" };
  return { entries, selected };
}

// what_bug_this_catches: a coherent positive measured duration is refused or loses its literal exact lookup.
test("coherent measured61seconds produces full2minute exact control without mutation", t => {
  t.diagnostic(JSON.stringify({ runtime: process.version, versions: process.versions, platform: process.platform, arch: process.arch }));
  const value = input(61), before = structuredClone(value);
  assert.deepEqual(createTravelMatrix(value.entries, value.selected).lookup(from, to, bucket),
    { minutes: 2, quality: "exact", provider: "geoapify", departureBucket: "2026-10-11T12" });
  assert.deepEqual(value, before);
});

// what_bug_this_catches: invalid numeric duration enters stored cells when finite/nonnegative validation is weakened.
test("negative NaN and both infinities receive exact entry0 duration error without mutation", () => {
  for (const seconds of [-1, NaN, Infinity, -Infinity]) {
    const value = input(seconds), before = structuredClone(value);
    assert.throws(() => createTravelMatrix(value.entries, value.selected),
      { name: "Error", message: "entry 0: seconds must be a finite non-negative number" });
    assert.deepEqual(value, before);
  }
});
