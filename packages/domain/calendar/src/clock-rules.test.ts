/**
 * Calendar clock rules. No database.
 * what_bug_this_catches: quiet hours opening at 07:29, a Friday clock moving
 * when only the Sunday meeting hour changes, or a late cutoff outside order.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_CLOCK_RULES,
  addCivilDays,
  assertCutoffOrder,
  fridaySaturdayUnchanged,
  isInsideQuietHours,
  scheduleClocks,
  utcToZoned,
  zonedToUtc,
  type ClockRule,
} from "./clocks.ts";

const sunday = { year: 2026, month: 10, day: 25, hour: 11, minute: 0 };
const now = "2026-10-23T12:00:00Z";

test("quiet hours include 21:00 and 07:29 and exclude 07:30 and 20:59", () => {
  assert.equal(isInsideQuietHours(21, 0), true);
  assert.equal(isInsideQuietHours(7, 29), true);
  assert.equal(isInsideQuietHours(7, 30), false);
  assert.equal(isInsideQuietHours(20, 59), false);
});

test("addCivilDays crosses the month and adds two days", () => {
  assert.deepEqual(addCivilDays({ year: 2026, month: 1, day: 31 }, 1), { year: 2026, month: 2, day: 1 });
  assert.deepEqual(addCivilDays({ year: 2026, month: 10, day: 23 }, 2), { year: 2026, month: 10, day: 25 });
});

test("zonedToUtc and utcToZoned round-trip 2026-10-23 09:30 America/New_York", () => {
  const local = { year: 2026, month: 10, day: 23, hour: 9, minute: 30 };
  const utc = zonedToUtc(local, "America/New_York");
  assert.deepEqual(utcToZoned(utc, "America/New_York"), local);
});

test("Friday and Saturday stay put when only the Sunday meeting hour changes", () => {
  const atEleven = scheduleClocks({ meeting: sunday, nowUtc: now });
  const atNoon = scheduleClocks({ meeting: { ...sunday, hour: 12 }, nowUtc: now });
  assert.equal(fridaySaturdayUnchanged(atEleven, atNoon), true);
  const movedFriday: ClockRule[] = DEFAULT_CLOCK_RULES.map((rule) =>
    rule.id === "driver_ask" ? { ...rule, hour: 19 } : rule,
  );
  const afterMove = scheduleClocks({ meeting: sunday, nowUtc: now, rules: movedFriday });
  assert.equal(fridaySaturdayUnchanged(atEleven, afterMove), false);
});

test("assertCutoffOrder throws when late_close is not between resolve_cutoff and zero", () => {
  const rules: ClockRule[] = DEFAULT_CLOCK_RULES.map((rule) =>
    rule.id === "late_close" ? { ...rule, offsetMinutes: -200 } : rule,
  );
  assert.throws(() => assertCutoffOrder(rules), /out_of_bounds_cutoff/);
});

test("scheduleClocks labels a Sunday 11:00 meeting against 2026-10-23T12:00:00Z", () => {
  const rows = scheduleClocks({ meeting: sunday, nowUtc: now });
  assert.equal(rows.length, DEFAULT_CLOCK_RULES.length);
  assert.ok(rows.every((row) => row.label === "will_run"));
  const ask = rows.find((row) => row.id === "driver_ask");
  assert.equal(ask?.local.hour, 18);
  assert.equal(ask?.local.minute, 0);
});
