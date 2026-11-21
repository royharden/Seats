// Pure helperStatus API coverage (WP05 / BL-030 A4); no actual leader-panel/provider proof.
import assert from "node:assert/strict";
import { test } from "node:test";
import { helperStatus } from "../src/status.ts";

const checked = "2026-10-11T08:50:00.000Z";
const checkedMs = Date.parse(checked);
const unknown = (lastCheckAt: string | null) => ({ state: "status_unknown", label: "status unknown", lastCheckAt });

// what_bug_this_catches: stale checks remain working, equality becomes stale, or fractional windows are rounded.
test("supplied positive and fractional windows preserve -1ms/equality/+1ms for success and failure", t => {
  t.diagnostic(JSON.stringify({ runtime: process.version, versions: process.versions, platform: process.platform, arch: process.arch }));
  for (const staleAfterMinutes of [0.25, 0.5, 1, 2.5, 7.25]) {
    for (const offset of [-1, 0, 1]) {
      const now = new Date(checkedMs + staleAfterMinutes * 60_000 + offset).toISOString();
      for (const succeeded of [true, false]) {
        const lastSuccessAt = succeeded ? checked : "2026-10-11T08:49:00.000Z";
        const result = helperStatus({ lastCheckAt: checked, lastSuccessAt, failingSince: checked, now, staleAfterMinutes });
        const expected = offset === 1 ? unknown(checked) : succeeded
          ? { state: "working", label: "working", lastCheckAt: checked }
          : { state: "unavailable", label: "unavailable", since: checked, lastSuccessAt, lastCheckAt: checked };
        assert.deepEqual(result, expected, `window ${staleAfterMinutes}, offset ${offset}, succeeded ${succeeded}`);
      }
    }
  }
});

// what_bug_this_catches: missing/future check metadata falsely announces a working or unavailable helper.
test("missing and future checks return exactly status unknown with last check metadata", () => {
  const now = "2026-10-11T08:52:00.000Z";
  for (const lastSuccessAt of [null, checked]) {
    assert.deepEqual(helperStatus({ lastCheckAt: null, lastSuccessAt, failingSince: checked, now, staleAfterMinutes: 2.5 }), unknown(null));
  }
  const future = "2026-10-11T08:52:00.001Z";
  for (const lastSuccessAt of [null, future]) {
    assert.deepEqual(helperStatus({ lastCheckAt: future, lastSuccessAt, failingSince: checked, now, staleAfterMinutes: 2.5 }), unknown(future));
  }
});

// what_bug_this_catches: a recent successful check is called unavailable, or failure loses since/last-success/check provenance.
test("recent success and failure expose only the exact API status metadata", () => {
  const now = "2026-10-11T08:52:00.000Z";
  for (const lastSuccessAt of [checked, "2026-10-11T08:51:00.000Z"]) {
    assert.deepEqual(helperStatus({ lastCheckAt: checked, lastSuccessAt, now, staleAfterMinutes: 2.5 }),
      { state: "working", label: "working", lastCheckAt: checked });
  }
  for (const lastSuccessAt of [null, "2026-10-11T08:49:59.999Z"]) {
    for (const failingSince of [undefined, null, "2026-10-11T08:49:59.999Z"]) {
      const result = helperStatus({ lastCheckAt: checked, lastSuccessAt, now, staleAfterMinutes: 2.5,
        ...(failingSince === undefined ? {} : { failingSince }) });
      assert.deepEqual(result, { state: "unavailable", label: "unavailable", since: failingSince ?? null, lastSuccessAt, lastCheckAt: checked });
    }
  }
});

// what_bug_this_catches: missing/invalid configuration silently selects a policy default or permits an unbounded window.
test("window is required positive finite configuration, with no five or ten minute default", () => {
  for (const staleAfterMinutes of [0, -0, -0.25, -1, NaN, Infinity, -Infinity, undefined]) {
    assert.throws(() => helperStatus({ lastCheckAt: checked, lastSuccessAt: checked, now: checked,
      staleAfterMinutes: staleAfterMinutes as number }), /staleAfterMinutes must be a positive number/);
  }
});
