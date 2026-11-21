export type RetentionAuthority =
  | "provisional-r2-24"
  | "accepted-oi-a8"
  | "provisional-former-ward"
  | "provisional-driver-contact"
  | "undecided";

export type RetentionWindow = {
  id: string;
  workingValue: string;
  authority: RetentionAuthority;
  days?: number;
  calendarMonths?: number;
  hours?: number;
};

export type RetentionConfig = {
  version: number;
  effectiveOn: string;
  windows: readonly RetentionWindow[];
  aiPayloadPersistence: "disabled";
};

export const INITIAL_RETENTION: RetentionConfig = {
  version: 1,
  effectiveOn: "2026-10-09",
  aiPayloadPersistence: "disabled",
  windows: [
    { id: "assisted-inactivity-warn", workingValue: "150 days", authority: "provisional-r2-24", days: 150 },
    { id: "assisted-inactivity-expire", workingValue: "180 days", authority: "provisional-r2-24", days: 180 },
    { id: "sms-bodies", workingValue: "30 days encrypted", authority: "provisional-r2-24", days: 30 },
    { id: "pickup-snapshots", workingValue: "90 days", authority: "provisional-r2-24", days: 90 },
    { id: "weekly-rows", workingValue: "13 months", authority: "provisional-r2-24", calendarMonths: 13 },
    { id: "audit", workingValue: "2 years", authority: "provisional-r2-24", days: 730 },
    { id: "backup-rotation", workingValue: "35 days", authority: "provisional-r2-24", days: 35 },
    { id: "former-ward-access", workingValue: "12 months", authority: "provisional-former-ward", days: 366 },
    { id: "driver-contact", workingValue: "3 hours", authority: "provisional-driver-contact" },
    { id: "deletion-undo", workingValue: "30 days", authority: "accepted-oi-a8", days: 30 },
    { id: "choice-journal", workingValue: "at least oldest restorable backup", authority: "accepted-oi-a8" },
    { id: "ai-payload", workingValue: "persistence disabled; period not approved", authority: "undecided" },
  ],
};

export type Deletion = {
  subjectId: string;
  requestedAt: string;
  purgeOn: string;
  sessionsEnded: true;
  contactGrantsRevoked: true;
  status: "pending-undo" | "purged";
};

function validDate(value: string): boolean {
  if (typeof value !== "string" || !/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const at = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === value;
}

/** Complete ISO instant, with local calendar checked before offset conversion.
 * Date.parse alone normalizes February30. Keep supported database microseconds
 * when comparing boundaries instead of rounding a revocation to milliseconds. */
function instantMicros(value: string): bigint | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match || !validDate(match[1]!) || Number(match[2]) > 23 || Number(match[3]) > 59 || Number(match[4]) > 59) return null;
  if (match[6] !== "Z" && (Number(match[6]!.slice(1, 3)) > 23 || Number(match[6]!.slice(4, 6)) > 59)) return null;
  const at = Date.parse(value);
  return Number.isSafeInteger(at) ? BigInt(at) * 1000n + BigInt((match[5] ?? "").padEnd(6, "0").slice(3)) : null;
}

function activityDate(value: string): string {
  // Activity accepts a whole date or whole ISO instant; never an arbitrary prefix.
  if (validDate(value)) return value;
  if (instantMicros(value) !== null) return value.slice(0, 10);
  throw new RangeError("Invalid retention activity date.");
}

function addDays(date: string, days: number): string {
  if (!validDate(date) || !Number.isSafeInteger(days) || days < 1) throw new RangeError("Invalid retention date.");
  const result = new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
  if (!validDate(result)) throw new RangeError("Retention date is not representable.");
  return result;
}

function windowDays(config: RetentionConfig, id: string): number {
  const found = config.windows.find((item) => item.id === id);
  if (!found || found.days === undefined || !Number.isSafeInteger(found.days) || found.days < 1) {
    throw new Error(`Missing day count for ${id}`);
  }
  return found.days;
}

function validSuppliedConfig(config: RetentionConfig): boolean {
  if (!config || !Number.isSafeInteger(config.version) || config.version < 1 || !validDate(config.effectiveOn)
    || config.aiPayloadPersistence !== "disabled" || !Array.isArray(config.windows)
    || config.windows.some(w => !w || typeof w.id !== "string")
    || new Set(config.windows.map(w => w.id)).size !== config.windows.length) return false;
  for (const w of config.windows) {
    if (!w || typeof w.id !== "string" || !w.id.trim()
      || (w.days !== undefined && (!Number.isSafeInteger(w.days) || w.days < 1))
      || (w.calendarMonths !== undefined && (!Number.isSafeInteger(w.calendarMonths) || w.calendarMonths < 1))
      || (w.hours !== undefined && (!Number.isFinite(w.hours) || w.hours <= 0))
      || [w.days, w.calendarMonths, w.hours].filter(v => v !== undefined).length > 1) return false;
  }
  const warn = config.windows.find(w => w.id === "assisted-inactivity-warn")?.days;
  const expiry = config.windows.find(w => w.id === "assisted-inactivity-expire")?.days;
  return Number.isSafeInteger(warn) && Number(warn) > 0 && Number.isSafeInteger(expiry) && Number(expiry) > Number(warn);
}

export function configureProvisional(
  config: RetentionConfig,
  id: string,
  days: number,
  effectiveOn: string,
): RetentionConfig | { error: "not-provisional" | "ai-period-not-approved" | "invalid-window" } {
  if (id === "ai-payload") return { error: "ai-period-not-approved" };
  if (!validSuppliedConfig(config)) return { error: "invalid-window" };
  const current = config.windows.find((item) => item.id === id);
  if (!current || !current.authority.startsWith("provisional")) return { error: "not-provisional" };
  if (!Number.isSafeInteger(days) || days < 1 || !validDate(effectiveOn) || !Number.isSafeInteger(config.version + 1)
    || current.calendarMonths !== undefined || current.hours !== undefined) return { error: "invalid-window" };
  const warn = id === "assisted-inactivity-warn" ? days : config.windows.find(item => item.id === "assisted-inactivity-warn")?.days;
  const expiry = id === "assisted-inactivity-expire" ? days : config.windows.find(item => item.id === "assisted-inactivity-expire")?.days;
  if (!Number.isSafeInteger(warn) || Number(warn) < 1 || !Number.isSafeInteger(expiry) || Number(expiry) <= Number(warn)) return { error: "invalid-window" };
  return {
    version: config.version + 1,
    effectiveOn,
    aiPayloadPersistence: "disabled",
    windows: config.windows.map((item) =>
      item.id === id ? { ...item, days, workingValue: `${days} days` } : item,
    ),
  };
}

/** A shorter window never erases stored rows by itself. */
export function planShortenedRetention(rowCount: number): { erased: 0; held: number } {
  return { erased: 0, held: rowCount };
}

export function assistedReviewDates(lastActiveOn: string, config: RetentionConfig = INITIAL_RETENTION): { warnOn: string; expireOn: string } {
  if (!validSuppliedConfig(config)) throw new RangeError("Invalid retention configuration.");
  const date = activityDate(lastActiveOn);
  return {
    warnOn: addDays(date, windowDays(config, "assisted-inactivity-warn")),
    expireOn: addDays(date, windowDays(config, "assisted-inactivity-expire")),
  };
}

export function requestSelfDeletion(subjectId: string, requestedAt: string, config: RetentionConfig = INITIAL_RETENTION): Deletion {
  if (!validSuppliedConfig(config) || instantMicros(requestedAt) === null) throw new RangeError("Invalid deletion request.");
  return {
    subjectId,
    requestedAt,
    purgeOn: addDays(requestedAt.slice(0, 10), windowDays(config, "deletion-undo")),
    sessionsEnded: true,
    contactGrantsRevoked: true,
    status: "pending-undo",
  };
}

export function driverContactOpen(input: {
  revokedAt: string | null;
  lastPromisedLegAt: string | null;
  now: string;
  windowHours?: number;
}): boolean {
  const now = instantMicros(input.now);
  if (now === null) return false;
  if (input.revokedAt !== null) {
    const revoked = instantMicros(input.revokedAt);
    if (revoked === null || revoked <= now) return false;
  }
  if (input.lastPromisedLegAt === null) return false;
  const hours = input.windowHours ?? 3;
  const promised = instantMicros(input.lastPromisedLegAt), duration = hours * 3_600_000_000;
  if (!Number.isFinite(hours) || hours <= 0 || promised === null || !Number.isSafeInteger(duration) || duration < 1) return false;
  return now < promised + BigInt(duration);
}
