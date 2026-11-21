// Finite synthetic WP05 matrix API checks; no live routing/provider/storage qualification.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createTravelMatrix, type MatrixEntry } from "../src/matrix.ts";

const from = { placeId: "synthetic_a", revision: 3 };
const to = { placeId: "synthetic_b", revision: 5 };
const bucket = "2026-10-11T12";
const now = "2026-10-11T11:00:00.000Z";
const expires = "2026-10-11T12:00:00.000Z";
const options = { now, provider: "geoapify" as const, profile: "drive" };
const unknown = { minutes: null, quality: "unknown", provider: null, departureBucket: null };
function entry(seconds = 60, measured = true): MatrixEntry {
  return { from: { ...from }, to: { ...to }, profile: "drive", departureBucket: bucket,
    result: { provider: "geoapify", product_version: "synthetic-v1", coordinate_revision: 3, profile: "drive",
      departure_bucket: bucket, generated_at: "2026-10-11T10:00:00.000Z", freshness_expires_at: expires,
      storage_policy_id: "synthetic-only", persistence_allowed: true, attribution: "fictional", result: { seconds, measured } } };
}

// what_bug_this_catches: a reverse leg or changed endpoint revision borrows another exact cell.
test("exact directed revision key hits; reverse and either revision mismatch return full unknown", t => {
  t.diagnostic(JSON.stringify({ runtime: process.version, versions: process.versions, platform: process.platform, arch: process.arch }));
  const matrix = createTravelMatrix([entry()], options);
  assert.deepEqual(matrix.lookup({ ...from }, { ...to }, bucket), { minutes: 1, quality: "exact", provider: "geoapify", departureBucket: bucket });
  for (const [a, b] of [[to, from], [{ ...from, revision: 4 }, to], [from, { ...to, revision: 6 }],
    [{ ...from, revision: 4 }, { ...to, revision: 6 }]]) {
    assert.deepEqual(matrix.lookup(a!, b!, bucket), unknown, `unknown ${a!.placeId}@${a!.revision}->${b!.placeId}@${b!.revision}`);
  }
});

// what_bug_this_catches: placeholder zero becomes a usable estimate, or measured zero is replaced with unknown.
test("unmeasured zero is refused while an explicitly measured zero remains exact zero", () => {
  assert.throws(() => createTravelMatrix([entry(0, false)], options), /zero duration is a placeholder unless the provider measured it/);
  assert.deepEqual(createTravelMatrix([entry(0, true)], options).lookup(from, to, bucket),
    { minutes: 0, quality: "exact", provider: "geoapify", departureBucket: bucket });
});

// what_bug_this_catches: rounding down or adding a minute at an exact minute distorts a measured duration.
test("59, 60 and 61 measured seconds round up to 1, 1 and 2 minutes", () => {
  for (const [seconds, minutes] of [[59, 1], [60, 1], [61, 2]] as const) {
    assert.deepEqual(createTravelMatrix([entry(seconds)], options).lookup(from, to, bucket),
      { minutes, quality: "exact", provider: "geoapify", departureBucket: bucket });
  }
});

// what_bug_this_catches: silently overwriting a duplicate leg/hour changes the promised lookup according to input order.
test("duplicate exact leg/hour is rejected for identical and differing measurements", () => {
  for (const seconds of [60, 61]) {
    const first = entry(), second = entry(seconds);
    assert.throws(() => createTravelMatrix([first, second], options), /duplicate leg and departure bucket/);
  }
});

// what_bug_this_catches: an exact hour hides expiry, expiry equality is fresh, or stale duration becomes invented zero/null.
test("expired exact-hour lookup keeps explicit stale label and recorded duration", () => {
  for (const [at, quality] of [["2026-10-11T11:59:59.999Z", "exact"], [expires, "stale"], ["2026-10-11T12:00:00.001Z", "stale"]] as const) {
    assert.deepEqual(createTravelMatrix([entry(61)], { ...options, now: at }).lookup(from, to, bucket),
      { minutes: 2, quality, provider: "geoapify", departureBucket: bucket });
  }
});
