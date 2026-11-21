// Finite pure route API tables (BL-030 G1/G5 and BL-008 G2); no real ETA/provider proof.
import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyMatrixLookup, timingLabel } from "../src/route.ts";
import type { MatrixLookup, MatrixQuality } from "../src/matrix.ts";

function lookup(quality: MatrixQuality): MatrixLookup {
  return quality === "unknown" ? { minutes: null, quality, provider: null, departureBucket: null }
    : { minutes: 2, quality, provider: "geoapify", departureBucket: "2026-10-11T12" };
}
const qualities = [
  ["exact", "exact"], ["different_hour", "estimate from a different hour"], ["stale", "unverified"], ["unknown", "unknown"],
] as const;

// what_bug_this_catches: nonexact/stale times certify ETA, or unknown yields zero rather than unavailable/null.
test("exact-address qualities have complete literal labels and ETA eligibility", t => {
  t.diagnostic(JSON.stringify({ runtime: process.version, versions: process.versions, platform: process.platform, arch: process.arch }));
  const cases = [
    ["exact", { usableForAutomaticTiming: true, durationSeconds: 120, certifyEta: true, owner: "automatic", reason: "ok", quality: "exact", timingLabel: "exact" }],
    ["different_hour", { usableForAutomaticTiming: true, durationSeconds: 120, certifyEta: false, owner: "automatic", reason: "different_hour", quality: "different_hour", timingLabel: "estimate from a different hour" }],
    ["stale", { usableForAutomaticTiming: true, durationSeconds: 120, certifyEta: false, owner: "automatic", reason: "stale", quality: "stale", timingLabel: "unverified" }],
    ["unknown", { usableForAutomaticTiming: false, durationSeconds: null, certifyEta: false, owner: "with_leaders", reason: "time_unavailable", quality: "unknown", timingLabel: "unknown" }],
  ] as const;
  for (const [quality, expected] of cases) assert.deepEqual(classifyMatrixLookup(lookup(quality), { precision: "exact_address", approximateConfirmed: false }), expected);
  for (const [quality, label] of qualities) assert.equal(timingLabel(quality), label);
});

// what_bug_this_catches: a matrix measurement makes area-only precision routable or assigns it an ETA.
test("area-only is refused for every matrix quality, with literal label preserved", () => {
  for (const [quality, label] of qualities) {
    assert.deepEqual(classifyMatrixLookup(lookup(quality), { precision: "area_only", approximateConfirmed: false }),
      { usableForAutomaticTiming: false, durationSeconds: null, certifyEta: false, owner: "with_leaders", reason: "area_only", quality, timingLabel: label });
  }
});

// what_bug_this_catches: unconfirmed approximate point becomes automatically usable or unknown invents a duration.
test("unconfirmed approximate precision remains with leaders", () => {
  for (const [quality, label] of qualities.slice(0, 3)) {
    assert.deepEqual(classifyMatrixLookup(lookup(quality), { precision: "approximate_road", approximateConfirmed: false }),
      { usableForAutomaticTiming: false, durationSeconds: 120, certifyEta: false, owner: "with_leaders", reason: "approximate_unconfirmed", quality, timingLabel: label });
  }
  assert.deepEqual(classifyMatrixLookup(lookup("unknown"), { precision: "approximate_road", approximateConfirmed: false }),
    { usableForAutomaticTiming: false, durationSeconds: null, certifyEta: false, owner: "with_leaders", reason: "time_unavailable", quality: "unknown", timingLabel: "unknown" });
});

// what_bug_this_catches: confirming approximate precision confers ETA certainty or hides stale/different-hour status.
test("confirmed approximate precision is usable only with known times and never certifies ETA", () => {
  const cases = [
    ["exact", { usableForAutomaticTiming: true, durationSeconds: 120, certifyEta: false, owner: "automatic", reason: "ok", quality: "exact", timingLabel: "exact" }],
    ["different_hour", { usableForAutomaticTiming: true, durationSeconds: 120, certifyEta: false, owner: "automatic", reason: "different_hour", quality: "different_hour", timingLabel: "estimate from a different hour" }],
    ["stale", { usableForAutomaticTiming: true, durationSeconds: 120, certifyEta: false, owner: "automatic", reason: "stale", quality: "stale", timingLabel: "unverified" }],
    ["unknown", { usableForAutomaticTiming: false, durationSeconds: null, certifyEta: false, owner: "with_leaders", reason: "time_unavailable", quality: "unknown", timingLabel: "unknown" }],
  ] as const;
  for (const [quality, expected] of cases) assert.deepEqual(classifyMatrixLookup(lookup(quality), { precision: "approximate_road", approximateConfirmed: true }), expected);
});

// what_bug_this_catches: a genuinely measured zero is lost or unknown metadata with a numeric zero becomes measured time.
test("measured exact zero is distinct from unknown null or unknown numeric zero", () => {
  const place = { precision: "exact_address" as const, approximateConfirmed: false };
  assert.deepEqual(classifyMatrixLookup({ ...lookup("exact"), minutes: 0 }, place),
    { usableForAutomaticTiming: true, durationSeconds: 0, certifyEta: true, owner: "automatic", reason: "ok", quality: "exact", timingLabel: "exact" });
  const expected = { usableForAutomaticTiming: false, durationSeconds: null, certifyEta: false, owner: "with_leaders", reason: "time_unavailable", quality: "unknown", timingLabel: "unknown" };
  assert.deepEqual(classifyMatrixLookup(lookup("unknown"), place), expected);
  assert.deepEqual(classifyMatrixLookup({ ...lookup("unknown"), minutes: 0 }, place), expected);
});
