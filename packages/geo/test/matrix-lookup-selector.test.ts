// Three finite lookup-selector cases, plain typed fields; no parser/calendar/provider/security policy.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createTravelMatrix, type MatrixEntry, type TravelMatrixOptions } from "../src/matrix.ts";
import type { PlaceRef } from "../src/types.ts";

const from = { placeId: "synthetic_a", revision: 3 }, to = { placeId: "synthetic_b", revision: 5 };
const bucket = "2026-10-11T12";
function fixture() {
  const entries: MatrixEntry[] = [{ from: { ...from }, to: { ...to }, profile: "drive", departureBucket: bucket,
    result: { provider: "geoapify", product_version: "synthetic-selector-v1", coordinate_revision: 3, profile: "drive",
      departure_bucket: bucket, generated_at: "2026-10-11T10:00:00.000Z", freshness_expires_at: "2026-10-11T13:00:00.000Z",
      storage_policy_id: "fictional-only", persistence_allowed: true, attribution: "fictional selector fixture",
      result: { seconds: 61, measured: true } } }];
  const selected: TravelMatrixOptions = { now: "2026-10-11T11:00:00.000Z", provider: "geoapify", profile: "drive" };
  const initial = structuredClone({ entries, selected });
  return { entries, selected, initial, matrix: createTravelMatrix(entries, selected) };
}
function expectRefusal(f: ReturnType<typeof fixture>, a: PlaceRef, b: PlaceRef, hour: string, message: string) {
  const selectors = { from: a, to: b, bucket: hour }, before = { ...f.initial, selectors: structuredClone(selectors) };
  assert.throws(() => f.matrix.lookup(a, b, hour), { name: "Error", message });
  assert.deepEqual({ entries: f.entries, selected: f.selected, selectors }, before);
}

// what_bug_this_catches: valid revision misses become invalid selectors, zero estimates or a foreign stored tuple.
test("coherent lookup is exact and a valid changed revision is full unknown rather than invalid", t => {
  t.diagnostic(JSON.stringify({ runtime: process.version, versions: process.versions, platform: process.platform, arch: process.arch }));
  const f = fixture(), selectors = { from: { ...from }, to: { ...to }, bucket }, changed = { ...from, revision: 4 };
  const before = { ...f.initial, selectors: structuredClone(selectors), changed: structuredClone(changed) };
  assert.deepEqual(f.matrix.lookup(selectors.from, selectors.to, selectors.bucket),
    { minutes: 2, quality: "exact", provider: "geoapify", departureBucket: "2026-10-11T12" });
  assert.deepEqual(f.matrix.lookup(changed, selectors.to, selectors.bucket),
    { minutes: null, quality: "unknown", provider: null, departureBucket: null });
  assert.deepEqual({ entries: f.entries, selected: f.selected, selectors, changed }, before);
});

// what_bug_this_catches: invalid from/to selectors silently turn into ordinary cache misses when lookup guards disappear.
test("from and to empty IDs or negative/fractional revisions give exact side-specific errors", () => {
  const f = fixture();
  for (const side of ["from", "to"] as const) {
    const base = side === "from" ? from : to;
    for (const [bad, message] of [
      [{ ...base, placeId: "" }, `${side}.placeId is required`],
      [{ ...base, revision: -1 }, `${side}.revision must be a non-negative integer`],
      [{ ...base, revision: 3.5 }, `${side}.revision must be a non-negative integer`],
    ] as const) {
      expectRefusal(f, side === "from" ? bad : { ...from }, side === "to" ? bad : { ...to }, bucket, message);
    }
  }
});

// what_bug_this_catches: a malformed bucket bypasses validation and returns an inferred alternate-hour result.
test("clearly malformed bucket strings give exact departureBucket format error", () => {
  const f = fixture();
  for (const hour of ["", "2026-10-11", "2026-10-11T12:00"]) {
    expectRefusal(f, { ...from }, { ...to }, hour, "departureBucket must be a one-hour UTC bucket like 2026-10-11T16");
  }
});
