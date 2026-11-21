/** Ordinary Sunday clock coverage only: no scheduler, storage or provider proof. */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_CLOCK_RULES,
  fridaySaturdayUnchanged,
  scheduleClocks,
  utcToZoned,
  zonedToUtc,
  type CivilTime,
  type ClockRule,
  type ScheduledClock,
} from "./clocks.ts";

const zone = "America/New_York";
const cases = [
  {
    name: "spring",
    meeting: { year: 2026, month: 3, day: 8, hour: 11, minute: 0 },
    now: "2026-03-05T12:00:00.000Z",
    meetingUtc: "2026-03-08T15:00:00.000Z",
    friday: { year: 2026, month: 3, day: 6 },
    saturday: { year: 2026, month: 3, day: 7 },
    weekdayUtc: ["2026-03-06T23:00:00.000Z", "2026-03-07T14:00:00.000Z", "2026-03-07T15:00:00.000Z",
      "2026-03-07T18:00:00.000Z", "2026-03-07T21:00:00.000Z", "2026-03-07T23:00:00.000Z", "2026-03-08T01:00:00.000Z"],
    sundayUtc: ["2026-03-08T12:30:00.000Z", "2026-03-08T13:45:00.000Z", "2026-03-08T14:15:00.000Z",
      "2026-03-08T14:30:00.000Z", "2026-03-08T14:50:00.000Z"],
    earlyResolveUtc: "2026-03-08T09:30:00.000Z",
    earlyLateUtc: "2026-03-08T11:15:00.000Z",
  },
  {
    name: "fall",
    meeting: { year: 2026, month: 11, day: 1, hour: 11, minute: 0 },
    now: "2026-10-29T12:00:00.000Z",
    meetingUtc: "2026-11-01T16:00:00.000Z",
    friday: { year: 2026, month: 10, day: 30 },
    saturday: { year: 2026, month: 10, day: 31 },
    weekdayUtc: ["2026-10-30T22:00:00.000Z", "2026-10-31T13:00:00.000Z", "2026-10-31T14:00:00.000Z",
      "2026-10-31T17:00:00.000Z", "2026-10-31T20:00:00.000Z", "2026-10-31T22:00:00.000Z", "2026-11-01T00:00:00.000Z"],
    sundayUtc: ["2026-11-01T13:30:00.000Z", "2026-11-01T14:45:00.000Z", "2026-11-01T15:15:00.000Z",
      "2026-11-01T15:30:00.000Z", "2026-11-01T15:50:00.000Z"],
    earlyResolveUtc: "2026-11-01T10:30:00.000Z",
    earlyLateUtc: "2026-11-01T12:15:00.000Z",
  },
] as const;

function clock(rows: ScheduledClock[], id: string): ScheduledClock {
  const found = rows.find(row => row.id === id);
  assert.ok(found, `missing ${id}`);
  return found;
}

const sundayRules = [
  ["resolve_cutoff", 8, 30], ["earliest_pickup", 9, 45], ["late_close", 10, 15],
  ["new_request_close", 10, 30], ["arrive_by", 10, 50],
] as const;
const weekdayRules = [
  ["driver_ask", 18], ["rider_ask", 9], ["driver_chase", 10], ["rider_reminder", 13],
  ["ordinary_close", 16], ["publish", 18], ["unacknowledged", 20],
] as const;

for (const fixture of cases) {
  // what_bug_this_catches: using the prior weekday's offset shifts the Sunday
  // meeting by an hour; an incorrect UTC/local pair must not round-trip itself.
  test(`${fixture.name} Sunday 11:00 has the independently specified UTC instant and local date`, () => {
    assert.equal(zonedToUtc(fixture.meeting, zone), fixture.meetingUtc);
    assert.deepEqual(utcToZoned(fixture.meetingUtc, zone), fixture.meeting);
  });

  // what_bug_this_catches: Sunday cutoff offsets must use the post-transition
  // Sunday offset, rather than a fixed UTC offset copied from Friday/Saturday.
  test(`${fixture.name} ordinary Sunday cutoff clocks retain local dates and exact UTC instants`, () => {
    const rows = scheduleClocks({ meeting: fixture.meeting, nowUtc: fixture.now, timeZone: zone });
    for (const [index, [id, hour, minute]] of sundayRules.entries()) {
      const row = clock(rows, id);
      assert.equal(row.kind, "sunday_offset");
      assert.deepEqual(row.local, { ...fixture.meeting, hour, minute });
      assert.equal(row.utc, fixture.sundayUtc[index]);
      assert.deepEqual(utcToZoned(row.utc, zone), row.local);
      assert.equal(row.label, "will_run");
    }
  });

  // what_bug_this_catches: moving a Sunday start, or applying its new UTC offset
  // to earlier days, must not move the fixed Friday ask or Saturday deadlines.
  test(`${fixture.name} Friday 18:00 and Saturday clocks stay fixed when Sunday moves to 08:00`, () => {
    const normal = scheduleClocks({ meeting: fixture.meeting, nowUtc: fixture.now, timeZone: zone });
    const early = scheduleClocks({ meeting: { ...fixture.meeting, hour: 8 }, nowUtc: fixture.now, timeZone: zone });
    for (const [index, [id, hour]] of weekdayRules.entries()) {
      const expected = { ...(index === 0 ? fixture.friday : fixture.saturday), hour, minute: 0 };
      for (const rows of [normal, early]) {
        const row = clock(rows, id);
        assert.equal(row.kind, "friday_saturday");
        assert.deepEqual(row.local, expected);
        assert.equal(row.utc, fixture.weekdayUtc[index]);
        assert.deepEqual(utcToZoned(row.utc, zone), expected);
      }
    }
    assert.equal(fridaySaturdayUnchanged(normal, early), true);
  });

  // what_bug_this_catches: an 08:00 special Sunday puts both automatic cutoffs
  // in quiet hours; the preview must show leaders_handle, with 07:30 still open.
  test(`${fixture.name} 08:00 preview marks both quiet cutoffs leaders_handle and leaves 07:30 open`, () => {
    const meeting = { ...fixture.meeting, hour: 8 };
    const rows = scheduleClocks({ meeting, nowUtc: fixture.now, timeZone: zone });
    for (const [id, hour, minute, utc] of [
      ["resolve_cutoff", 5, 30, fixture.earlyResolveUtc], ["late_close", 7, 15, fixture.earlyLateUtc],
    ] as const) {
      const row = clock(rows, id);
      assert.deepEqual(row.local, { ...meeting, hour, minute });
      assert.equal(row.utc, utc);
      assert.equal(row.label, "leaders_handle");
    }
    assert.deepEqual(clock(rows, "new_request_close").local, { ...meeting, hour: 7, minute: 30 });
    assert.equal(clock(rows, "new_request_close").label, "will_run");
    assert.equal(clock(rows, "morning_recap").label, "will_run");
    assert.equal(clock(rows, "earliest_pickup").label, "inside_quiet_hours");
  });

  // what_bug_this_catches: the leaders-handle preview must not relabel a cutoff
  // already reached as future work; current API treats equality as passed.
  test(`${fixture.name} early preview retains already_passed at cutoff equality`, () => {
    const meeting = { ...fixture.meeting, hour: 8 };
    const rows = scheduleClocks({ meeting, nowUtc: fixture.earlyResolveUtc, timeZone: zone });
    assert.equal(clock(rows, "resolve_cutoff").label, "already_passed");
    assert.equal(clock(rows, "late_close").label, "leaders_handle");
  });
}

const invalidRules: Array<[string, ClockRule[]]> = [
  ["missing resolve", DEFAULT_CLOCK_RULES.filter(rule => rule.id !== "resolve_cutoff")],
  ["missing late", DEFAULT_CLOCK_RULES.filter(rule => rule.id !== "late_close")],
  ["missing offset", DEFAULT_CLOCK_RULES.map(rule => rule.id === "late_close" ? { ...rule, offsetMinutes: undefined } : { ...rule })],
  ["reversed", DEFAULT_CLOCK_RULES.map(rule => rule.id === "late_close" ? { ...rule, offsetMinutes: -200 } : { ...rule })],
  ["equal", DEFAULT_CLOCK_RULES.map(rule => rule.id === "late_close" ? { ...rule, offsetMinutes: -150 } : { ...rule })],
  ["at meeting", DEFAULT_CLOCK_RULES.map(rule => rule.id === "late_close" ? { ...rule, offsetMinutes: 0 } : { ...rule })],
  ["after meeting", DEFAULT_CLOCK_RULES.map(rule => rule.id === "late_close" ? { ...rule, offsetMinutes: 1 } : { ...rule })],
];
for (const [label, rules] of invalidRules) {
  // what_bug_this_catches: malformed or unordered automatic cutoffs must fail
  // the existing API contract, not produce a superficially useful preview.
  test(`invalid cutoff order (${label}) refuses preview without mutating its input`, () => {
    const meeting: CivilTime = { year: 2026, month: 11, day: 1, hour: 8, minute: 0 };
    const before = JSON.stringify([meeting, rules, DEFAULT_CLOCK_RULES]);
    assert.throws(() => scheduleClocks({ meeting, rules, nowUtc: "2026-10-29T12:00:00.000Z", timeZone: zone }), /out_of_bounds_cutoff/);
    assert.equal(JSON.stringify([meeting, rules, DEFAULT_CLOCK_RULES]), before);
  });
}
