// Synthetic geometry/rank API invariants; no road distance, ETA, arrival or detour qualification.
import assert from "node:assert/strict";
import { test } from "node:test";
import { haversineRank, rankByHaversine, type HaversineRank } from "../src/haversine.ts";

function assertRankingOnly(rank: HaversineRank) {
  assert.equal(rank.kind, "haversine_rank");
  assert.equal(rank.certifiesTime, false);
  assert.deepEqual(Object.keys(rank).sort(), ["certifiesTime", "kind", "straightLineMeters"]);
  assert.equal(Object.hasOwn(rank, "minutes"), false);
  assert.equal(Object.hasOwn(rank, "seconds"), false);
  assert.equal(Object.isFrozen(rank), true);
  assert.equal(Number.isNaN(Number(rank)), true);
  assert.equal(Number.isFinite(rank.straightLineMeters), true);
  assert.ok(rank.straightLineMeters >= 0);
}

// what_bug_this_catches: valid endpoint extrema fail, coincident points gain distance, or rankings gain time semantics.
test("same point including valid latitude/longitude extrema gives frozen ranking-only zero", t => {
  t.diagnostic(JSON.stringify({ runtime: process.version, versions: process.versions, platform: process.platform, arch: process.arch }));
  for (const point of [{ lat: 0, lon: 0 }, { lat: 90, lon: 180 }, { lat: 90, lon: -180 },
    { lat: -90, lon: 180 }, { lat: -90, lon: -180 }]) {
    const rank = haversineRank(point, { ...point });
    assertRankingOnly(rank);
    assert.equal(rank.straightLineMeters, 0);
  }
});

// what_bug_this_catches: endpoint order changes geometry or a valid rank becomes negative/nonfinite.
test("valid distinct synthetic points have finite nonnegative symmetric distances within 1e-6 metre", () => {
  const pairs = [
    [{ lat: 0, lon: 0 }, { lat: 0, lon: 1 }],
    [{ lat: 12.5, lon: -45.25 }, { lat: -31.25, lon: 110.5 }],
    [{ lat: 90, lon: 180 }, { lat: -90, lon: -180 }],
  ] as const;
  for (const [from, to] of pairs) {
    const forward = haversineRank(from, to), reverse = haversineRank(to, from);
    assertRankingOnly(forward); assertRankingOnly(reverse);
    assert.ok(forward.straightLineMeters > 0);
    assert.ok(Math.abs(forward.straightLineMeters - reverse.straightLineMeters) <= 1e-6, "absolute symmetry tolerance is one millionth metre");
  }
});

// what_bug_this_catches: ranking reverses near/far, reorders equal-distance ties or replaces caller candidate identity.
test("near/far ranks increase, preserve candidate identity, and equal-distance ties retain input order", () => {
  const origin = { lat: 0, lon: 0 };
  const far = { id: "far", point: { lat: 0, lon: 3 } }, nearFirst = { id: "near-first", point: { lat: 0, lon: 1 } };
  const middle = { id: "middle", point: { lat: 0, lon: 2 } }, nearSecond = { id: "near-second", point: { lat: 0, lon: 1 } };
  const input = Object.freeze([far, nearFirst, middle, nearSecond]);
  const result = rankByHaversine(origin, input);
  assert.equal(result.length, 4);
  [nearFirst, nearSecond, middle, far].forEach((candidate, index) => {
    assert.equal(result[index]!.candidate, candidate); assertRankingOnly(result[index]!.rank);
  });
  assert.equal(result[0]!.rank.straightLineMeters, result[1]!.rank.straightLineMeters);
  assert.ok(result[1]!.rank.straightLineMeters < result[2]!.rank.straightLineMeters);
  assert.ok(result[2]!.rank.straightLineMeters < result[3]!.rank.straightLineMeters);
  assert.deepEqual(input, [far, nearFirst, middle, nearSecond]);
  const reversedTies = rankByHaversine(origin, [nearSecond, nearFirst]);
  assert.equal(reversedTies[0]!.candidate, nearSecond); assert.equal(reversedTies[1]!.candidate, nearFirst);
});

// what_bug_this_catches: invalid coordinates at either endpoint are silently clamped or enter the ranking formula.
test("both endpoints refuse out-of-range and nonfinite latitude/longitude", () => {
  const valid = { lat: 0, lon: 0 };
  for (const [axis, values] of [["lat", [90.000001, -90.000001, NaN, Infinity, -Infinity]],
    ["lon", [180.000001, -180.000001, NaN, Infinity, -Infinity]]] as const) {
    for (const value of values) {
      const bad = { ...valid, [axis]: value };
      assert.throws(() => haversineRank(bad, valid), /from must be a valid coordinate/);
      assert.throws(() => haversineRank(valid, bad), /to must be a valid coordinate/);
    }
  }
});
