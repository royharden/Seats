/** Local civil clocks for one ward. Sunday offsets move with the meeting. Friday and Saturday times do not. */

export const DEFAULT_TIME_ZONE = "America/New_York";
export const QUIET_START_MINUTES = 21 * 60;
export const QUIET_END_MINUTES = 7 * 60 + 30;

export interface CivilDate {
  year: number;
  month: number;
  day: number;
}

export interface CivilTime extends CivilDate {
  hour: number;
  minute: number;
}

export type ClockKind = "friday_saturday" | "sunday_offset" | "quiet_end" | "event_absolute";
export type ClockLabel = "will_run" | "already_passed" | "inside_quiet_hours" | "leaders_handle";

export interface ClockRule {
  id: string;
  kind: ClockKind;
  weekday?: number;
  hour?: number;
  minute?: number;
  offsetMinutes?: number;
}

/** Defaults for an 11:00 Sunday. Offsets are minutes before the meeting start. */
export const DEFAULT_CLOCK_RULES: readonly ClockRule[] = [
  { id: "driver_ask", kind: "friday_saturday", weekday: 5, hour: 18, minute: 0 },
  { id: "rider_ask", kind: "friday_saturday", weekday: 6, hour: 9, minute: 0 },
  { id: "driver_chase", kind: "friday_saturday", weekday: 6, hour: 10, minute: 0 },
  { id: "rider_reminder", kind: "friday_saturday", weekday: 6, hour: 13, minute: 0 },
  { id: "ordinary_close", kind: "friday_saturday", weekday: 6, hour: 16, minute: 0 },
  { id: "publish", kind: "friday_saturday", weekday: 6, hour: 18, minute: 0 },
  { id: "unacknowledged", kind: "friday_saturday", weekday: 6, hour: 20, minute: 0 },
  { id: "morning_recap", kind: "quiet_end", hour: 7, minute: 30 },
  { id: "resolve_cutoff", kind: "sunday_offset", offsetMinutes: -150 },
  { id: "earliest_pickup", kind: "sunday_offset", offsetMinutes: -75 },
  { id: "late_close", kind: "sunday_offset", offsetMinutes: -45 },
  { id: "new_request_close", kind: "sunday_offset", offsetMinutes: -30 },
  { id: "arrive_by", kind: "sunday_offset", offsetMinutes: -10 },
];

export interface ScheduledClock {
  id: string;
  kind: ClockKind;
  local: CivilTime;
  utc: string;
  label: ClockLabel;
}

export function addCivilDays(date: CivilDate, days: number): CivilDate {
  const next = new Date(Date.UTC(date.year, date.month - 1, date.day + days));
  return {
    year: next.getUTCFullYear(),
    month: next.getUTCMonth() + 1,
    day: next.getUTCDate(),
  };
}

export function minutesOfDay(hour: number, minute: number): number {
  return hour * 60 + minute;
}

/** Quiet hours are [21:00, 07:30). 07:30 is the first send opening. */
export function isInsideQuietHours(hour: number, minute: number): boolean {
  const value = minutesOfDay(hour, minute);
  return value >= QUIET_START_MINUTES || value < QUIET_END_MINUTES;
}

export function zonedToUtc(local: CivilTime, timeZone = DEFAULT_TIME_ZONE): string {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const offsetMs = (instant: Date): number => {
    const parts = Object.fromEntries(
      formatter
        .formatToParts(instant)
        .filter((part) => part.type !== "literal")
        .map((part) => [part.type, part.value]),
    );
    const asUtc = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour),
      Number(parts.minute),
      Number(parts.second),
    );
    return asUtc - instant.getTime();
  };
  const guess = new Date(Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, 0));
  const once = new Date(guess.getTime() - offsetMs(guess));
  return new Date(guess.getTime() - offsetMs(once)).toISOString();
}

export function utcToZoned(utcIso: string, timeZone = DEFAULT_TIME_ZONE): CivilTime {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
  const parts = Object.fromEntries(
    formatter
      .formatToParts(new Date(utcIso))
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, part.value]),
  );
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
  };
}

function localForRule(meeting: CivilTime, rule: ClockRule): CivilTime {
  if (rule.kind === "friday_saturday") {
    const sunday = new Date(Date.UTC(meeting.year, meeting.month - 1, meeting.day));
    const weekday = sunday.getUTCDay();
    if (weekday !== 0) {
      throw new Error("meeting date must be a Sunday");
    }
    const delta = (rule.weekday ?? 0) - 7;
    const date = addCivilDays(meeting, delta);
    return { ...date, hour: rule.hour ?? 0, minute: rule.minute ?? 0 };
  }
  if (rule.kind === "quiet_end") {
    return { ...meeting, hour: rule.hour ?? 7, minute: rule.minute ?? 30 };
  }
  const start = minutesOfDay(meeting.hour, meeting.minute) + (rule.offsetMinutes ?? 0);
  if (start < 0 || start >= 24 * 60) {
    throw new Error("out_of_bounds_cutoff");
  }
  return { ...meeting, hour: Math.floor(start / 60), minute: start % 60 };
}

export function assertCutoffOrder(rules: readonly ClockRule[] = DEFAULT_CLOCK_RULES): void {
  const resolve = rules.find((rule) => rule.id === "resolve_cutoff");
  const late = rules.find((rule) => rule.id === "late_close");
  if (!resolve || !late || resolve.offsetMinutes === undefined || late.offsetMinutes === undefined) {
    throw new Error("out_of_bounds_cutoff");
  }
  if (!(resolve.offsetMinutes < late.offsetMinutes && late.offsetMinutes < 0)) {
    throw new Error("out_of_bounds_cutoff");
  }
}

export function scheduleClocks(input: {
  meeting: CivilTime;
  nowUtc: string;
  rules?: readonly ClockRule[];
  timeZone?: string;
}): ScheduledClock[] {
  const rules = input.rules ?? DEFAULT_CLOCK_RULES;
  assertCutoffOrder(rules);
  const timeZone = input.timeZone ?? DEFAULT_TIME_ZONE;
  const now = Date.parse(input.nowUtc);
  const rows: ScheduledClock[] = rules.map((rule) => {
    const local = localForRule(input.meeting, rule);
    const utc = zonedToUtc(local, timeZone);
    let label: ClockLabel = Date.parse(utc) <= now ? "already_passed" : "will_run";
    if (label === "will_run" && isInsideQuietHours(local.hour, local.minute)) {
      label = "inside_quiet_hours";
    }
    return { id: rule.id, kind: rule.kind, local, utc, label };
  });
  const resolve = rows.find((row) => row.id === "resolve_cutoff");
  const late = rows.find((row) => row.id === "late_close");
  if (
    resolve &&
    late &&
    isInsideQuietHours(resolve.local.hour, resolve.local.minute) &&
    isInsideQuietHours(late.local.hour, late.local.minute)
  ) {
    for (const row of rows) {
      if (row.id === "resolve_cutoff" || row.id === "late_close") {
        row.label = row.label === "already_passed" ? row.label : "leaders_handle";
      }
    }
  }
  return rows;
}

/** Friday and Saturday local times stay put when only the Sunday meeting moves. */
export function fridaySaturdayUnchanged(before: ScheduledClock[], after: ScheduledClock[]): boolean {
  const fixed = new Set(["friday_saturday"]);
  return before
    .filter((row) => fixed.has(row.kind))
    .every((row) => {
      const next = after.find((candidate) => candidate.id === row.id);
      return (
        next !== undefined &&
        next.utc === row.utc &&
        next.local.hour === row.local.hour &&
        next.local.minute === row.local.minute
      );
    });
}
