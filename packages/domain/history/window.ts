import { INITIAL_RETENTION, type RetentionConfig, type RetentionWindow } from "../privacy/retention.ts";

const DAY = 86_400_000;

function calendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** Input is an internal service clock, never the browser's date or timezone. */
export function historyDate(viewedOn: string): string | null {
  // A date-only input is an already resolved America/New_York calendar date.
  if (calendarDate(viewedOn)) return viewedOn;
  if (!calendarDate(viewedOn.slice(0, 10)) || !/T.*(?:Z|[+-]\d{2}:\d{2})$/.test(viewedOn)) return null;
  const instant = new Date(viewedOn);
  if (!Number.isFinite(instant.getTime())) return null;
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(instant);
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}

export function isSunday(value: string): boolean {
  return calendarDate(value) && new Date(`${value}T00:00:00Z`).getUTCDay() === 0;
}

/** Calendar anniversary, clamped to destination month end, like a date + SQL month interval. */
export function retentionExpiresOn(date: string, window: RetentionWindow): string | null {
  if (!calendarDate(date) || window.hours !== undefined
    || (window.days === undefined) === (window.calendarMonths === undefined)) return null;
  const amount = window.calendarMonths ?? window.days;
  if (amount === undefined || !Number.isSafeInteger(amount) || amount < 0) return null;
  const start = new Date(`${date}T00:00:00Z`);
  let end: Date;
  if (window.calendarMonths !== undefined) {
    const total = start.getUTCFullYear() * 12 + start.getUTCMonth() + amount;
    if (!Number.isSafeInteger(total) || total < 0 || total > 119999) return null;
    const year = Math.floor(total / 12), month = total % 12;
    const last = new Date(0); last.setUTCFullYear(year, month + 1, 0); last.setUTCHours(0, 0, 0, 0);
    end = new Date(0); end.setUTCFullYear(year, month, Math.min(start.getUTCDate(), last.getUTCDate())); end.setUTCHours(0, 0, 0, 0);
  } else end = new Date(start.getTime() + amount * DAY);
  return Number.isFinite(end.getTime()) && end.getUTCFullYear() <= 9999 ? end.toISOString().slice(0, 10) : null;
}

/** Retention durations come only from the existing configurable registry. */
export function historyWindow(viewedOn: string, config: RetentionConfig = INITIAL_RETENTION) {
  const today = historyDate(viewedOn);
  if (today === null) return null;
  const weekly = config.windows.find(item => item.id === "weekly-rows");
  const pickup = config.windows.find(item => item.id === "pickup-snapshots");
  if (!weekly || !pickup || retentionExpiresOn(today, weekly) === null || retentionExpiresOn(today, pickup) === null) return null;
  return { today, weekly, pickup };
}

export function retainedSunday(sunday: string, window: NonNullable<ReturnType<typeof historyWindow>>): boolean {
  const expiry = retentionExpiresOn(sunday, window.weekly);
  return isSunday(sunday) && sunday < window.today && expiry !== null && expiry > window.today;
}

export function retainedPickup(sunday: string, window: NonNullable<ReturnType<typeof historyWindow>>): boolean {
  const expiry = retentionExpiresOn(sunday, window.pickup);
  return expiry !== null && expiry > window.today;
}

export function recentSundaySet(rows: readonly { sunday: string }[], showEarlier = false): ReadonlySet<string> {
  const sundays = [...new Set(rows.map((row) => row.sunday))].sort().reverse();
  return new Set(showEarlier ? sundays : sundays.slice(0, 8));
}
