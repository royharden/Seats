/**
 * Calendar pin helpers. No database.
 * what_bug_this_catches: a one-digit time accepted, a digest that changes
 * when only the label changes, or a Sunday clock list missing a named id.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ScheduledClock } from "./clocks.ts";
import {
  clockDigest,
  clockInstant,
  localDateKey,
  localTimeKey,
  occurrenceClocks,
  parseLocalTime,
  type OccurrenceRecord,
} from "./store.ts";

const clock = (overrides: Partial<ScheduledClock> = {}): ScheduledClock => ({
  id: "driver_ask",
  kind: "friday_saturday",
  local: { year: 2026, month: 10, day: 23, hour: 18, minute: 0 },
  utc: "2026-10-23T22:00:00.000Z",
  label: "will_run",
  ...overrides,
});

const sunday: OccurrenceRecord = {
  occurrenceId: "10000000-0000-4000-8000-000000000051",
  seriesId: "10000000-0000-4000-8000-000000000052",
  localDate: { year: 2026, month: 10, day: 25 },
  start: { hour: 11, minute: 0 },
  venue: "chapel",
  status: "scheduled",
  revision: 1,
  inputVersion: 1,
  progressVersion: 1,
  freshAnswersFrom: null,
  timeZone: "America/New_York",
  kind: "sunday",
};

test("parseLocalTime, localDateKey, and localTimeKey pin the stated values", () => {
  assert.deepEqual(parseLocalTime("09:30"), { hour: 9, minute: 30 });
  assert.throws(() => parseLocalTime("24:00"), /invalid local time 24:00/);
  assert.throws(() => parseLocalTime("9:30"), /invalid local time 9:30/);
  assert.equal(localDateKey({ year: 2026, month: 10, day: 5 }), "2026-10-05");
  assert.equal(localTimeKey({ hour: 9, minute: 5 }), "09:05");
});

test("clockInstant returns the named utc and throws when the id is absent", () => {
  const instant = clockInstant([clock()], "driver_ask");
  assert.equal(instant.toISOString(), "2026-10-23T22:00:00.000Z");
  assert.throws(() => clockInstant([clock()], "absent"), /missing clock absent/);
});

test("clockDigest ignores label and changes when utc changes", () => {
  const left = clock({ label: "will_run" });
  const right = clock({ label: "already_passed" });
  assert.equal(clockDigest([left]), clockDigest([right]));
  assert.notEqual(clockDigest([left]), clockDigest([clock({ utc: "2026-10-23T23:00:00.000Z" })]));
});

test("a Sunday 11:00 occurrence labels every named clock will_run", () => {
  const rows = occurrenceClocks(sunday, new Date("2026-10-23T12:00:00Z"));
  assert.deepEqual(rows.map((row) => row.id), [
    "driver_ask",
    "rider_ask",
    "driver_chase",
    "rider_reminder",
    "ordinary_close",
    "publish",
    "unacknowledged",
    "morning_recap",
    "resolve_cutoff",
    "earliest_pickup",
    "late_close",
    "new_request_close",
    "arrive_by",
  ]);
  assert.ok(rows.every((row) => row.label === "will_run"));
});
