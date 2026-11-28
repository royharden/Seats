/** Postgres reads for one Sunday. Every query carries an explicit tenant predicate and runs under forced RLS. */
import type { Tx } from "@seats/db";
import { types as nodeTypes } from "node:util";
import { canonicalDigest } from "@seats/shared";
import { type CivilDate, type ScheduledClock, scheduleClocks, utcToZoned } from "./clocks.ts";

export type OccurrenceStatus = "scheduled" | "cancelled" | "no_meeting";

export interface OccurrenceRecord {
  occurrenceId: string;
  seriesId: string;
  localDate: CivilDate;
  start: { hour: number; minute: number };
  venue: string;
  status: OccurrenceStatus;
  revision: number;
  inputVersion: number;
  progressVersion: number;
  /** Answers received before this instant no longer count (set when a cancelled Sunday is restored). */
  freshAnswersFrom: Date | null;
  timeZone: string;
  kind?: "sunday" | "one_off";
  eventDeadlines?: import("./one-off-event.ts").EventDeadlines;
}

interface OccurrenceRow extends Record<string, unknown> {
  occurrence_id: string;
  series_id: string;
  local_date: string;
  start_local: string;
  venue: string;
  status: OccurrenceStatus;
  revision: number;
  input_version: number;
  progress_version: number;
  fresh_answers_from: Date | null;
  timezone: string;
}

function parseDate(value: string): CivilDate {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) {
    throw new Error(`unexpected local_date ${value}`);
  }
  return { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
}

function parseTime(value: string): { hour: number; minute: number } {
  const match = /^(\d{2}):(\d{2})$/.exec(value);
  if (!match) {
    throw new Error(`unexpected start_local ${value}`);
  }
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

function toRecord(row: OccurrenceRow): OccurrenceRecord {
  return {
    occurrenceId: row.occurrence_id,
    seriesId: row.series_id,
    localDate: parseDate(row.local_date),
    start: parseTime(row.start_local),
    venue: row.venue,
    status: row.status,
    revision: row.revision,
    inputVersion: row.input_version,
    progressVersion: row.progress_version,
    freshAnswersFrom: row.fresh_answers_from ? new Date(row.fresh_answers_from) : null,
    timeZone: row.timezone,
  };
}

const SELECT_OCCURRENCE = `
  SELECT o.occurrence_id::text, o.series_id::text, o.local_date::text,
         to_char(o.start_local, 'HH24:MI') AS start_local, o.venue, o.status, o.revision,
         o.input_version, o.progress_version, o.fresh_answers_from, t.timezone
  FROM occurrence o
  JOIN tenant t ON t.tenant_id = o.tenant_id
  WHERE o.tenant_id = $1::uuid AND o.occurrence_id = $2::uuid`;

const APPLY = Reflect.apply;
const IS_PROXY = nodeTypes.isProxy;
const DATE_TIME = Date.prototype.getTime;
const INVALID_DATA = Symbol("invalid calendar data");

/** SQL results are data, never an opportunity to execute getters or Proxy traps.
 * Copy nested metadata too, so no source-owned object escapes into later consumers. */
function ownCalendarData(value: unknown, ancestors: Set<object>): unknown {
  if (value === null || ["string", "number", "boolean", "undefined"].includes(typeof value)) return value;
  if (typeof value !== "object" || IS_PROXY(value) || ancestors.has(value)) return INVALID_DATA;
  const prototype = Object.getPrototypeOf(value);
  if (prototype === Date.prototype) {
    if (Reflect.ownKeys(value).length !== 0) return INVALID_DATA;
    const instant = APPLY(DATE_TIME, value, []) as number;
    return Number.isFinite(instant) ? new Date(instant) : INVALID_DATA;
  }
  const array = Array.isArray(value);
  if (prototype !== (array ? Array.prototype : Object.prototype) && !(prototype === null && !array)) return INVALID_DATA;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const copy: Record<string, unknown> = array ? [] as unknown as Record<string, unknown> : Object.create(null) as Record<string, unknown>;
  ancestors.add(value);
  for (const key of Reflect.ownKeys(descriptors)) {
    if (typeof key !== "string") { ancestors.delete(value); return INVALID_DATA; }
    const descriptor = descriptors[key]!;
    if (!Object.hasOwn(descriptor, "value")) { ancestors.delete(value); return INVALID_DATA; }
    if (array && key === "length") continue;
    if (array && !/^(0|[1-9]\d*)$/.test(key)) { ancestors.delete(value); return INVALID_DATA; }
    const child = ownCalendarData(descriptor.value, ancestors);
    if (child === INVALID_DATA) { ancestors.delete(value); return INVALID_DATA; }
    copy[key] = child;
  }
  ancestors.delete(value);
  return copy;
}

/** One descriptor-owned row; array slots and row/draft fields are never evaluated. */
export function calendarReadSingleRow(rows: unknown): Record<string, unknown> | null {
  if (!rows || typeof rows !== "object" || IS_PROXY(rows) || !Array.isArray(rows)) return null;
  const descriptors = Object.getOwnPropertyDescriptors(rows) as unknown as Record<string, PropertyDescriptor>;
  const length = descriptors.length;
  const first = descriptors["0"];
  if (!length || !Object.hasOwn(length, "value") || length.value !== 1 || !first || !Object.hasOwn(first, "value")) return null;
  // Reject accessors even on unused array properties rather than retaining executable data.
  if (Reflect.ownKeys(descriptors).some(key => typeof key !== "string" || !Object.hasOwn(descriptors[key]!, "value"))) return null;
  const row = ownCalendarData(first.value, new Set());
  return row && typeof row === "object" && !Array.isArray(row) && Object.getPrototypeOf(row) === null ? row as Record<string, unknown> : null;
}

function occurrenceRow(row: Record<string, unknown> | null): row is OccurrenceRow {
  return row !== null && ["occurrence_id", "series_id", "local_date", "start_local", "venue", "timezone"].every(key => typeof row[key] === "string")
    && (row.status === "scheduled" || row.status === "cancelled" || row.status === "no_meeting")
    && [row.revision, row.input_version, row.progress_version].every(value => typeof value === "number" && Number.isSafeInteger(value))
    && (row.fresh_answers_from === null || row.fresh_answers_from instanceof Date);
}
/** Method custody only; neither helper issues member, policy or event access. */
export function captureCalendarReadQuery(tx: Tx): Tx["query"] | null {
  if (!tx || typeof tx !== "object" || IS_PROXY(tx)) return null;
  const descriptor = Object.getOwnPropertyDescriptor(tx, "query");
  return descriptor && Object.hasOwn(descriptor, "value") && typeof descriptor.value === "function"
    && !IS_PROXY(descriptor.value) ? descriptor.value as Tx["query"] : null;
}
export function calendarReadQueryIsCurrent(tx: Tx, query: Tx["query"]): boolean {
  return captureCalendarReadQuery(tx) === query;
}

export async function readOccurrence(tx: Tx, tenantId: string, occurrenceId: string): Promise<OccurrenceRecord | null> {
  const query = captureCalendarReadQuery(tx);
  if (!query) return null;
  const rows = await APPLY(query, tx, [SELECT_OCCURRENCE, [tenantId, occurrenceId]]) as OccurrenceRow[];
  if (!calendarReadQueryIsCurrent(tx, query)) return null;
  const row = calendarReadSingleRow(rows);
  if (!occurrenceRow(row)) return null;
  const record = toRecord(row);
  return calendarReadQueryIsCurrent(tx, query) ? record : null;
}

/** Locks the Sunday row for the rest of the transaction. Callers read the clock only after this returns. */
export async function lockOccurrence(tx: Tx, tenantId: string, occurrenceId: string): Promise<OccurrenceRecord | null> {
  const query = captureCalendarReadQuery(tx);
  if (!query) return null;
  const rows = await APPLY(query, tx, [`${SELECT_OCCURRENCE} FOR UPDATE OF o`, [tenantId, occurrenceId]]) as OccurrenceRow[];
  if (!calendarReadQueryIsCurrent(tx, query)) return null;
  const row = calendarReadSingleRow(rows);
  if (!occurrenceRow(row)) return null;
  const record = toRecord(row);
  return calendarReadQueryIsCurrent(tx, query) ? record : null;
}

/**
 * Advances input_version only if it still equals the version read under the lock (design decision
 * decisions.T2-004 item 3). Returns the new version, or null when another writer advanced it.
 */
export async function advanceInputVersion(tx: Tx, tenantId: string, occurrence: OccurrenceRecord): Promise<number | null> {
  const rows = await tx.query<{ input_version: number }>(
    `UPDATE occurrence SET input_version = input_version + 1
     WHERE tenant_id = $1::uuid AND occurrence_id = $2::uuid AND input_version = $3
     RETURNING input_version`,
    [tenantId, occurrence.occurrenceId, occurrence.inputVersion],
  );
  const next = rows[0]?.input_version ?? null;
  if (next !== null) {
    occurrence.inputVersion = next;
  }
  return next;
}

export function occurrenceClocks(occurrence: OccurrenceRecord, now: Date): ScheduledClock[] {
  if(occurrence.kind==="one_off"){
    const d=occurrence.eventDeadlines;if(!d)throw new Error("event deadlines unavailable");
    const entries=[["rider_ask",d.requestOpensAt],["ordinary_close",d.confirmationClosesAt],["publish",d.publishAt],
      ["resolve_cutoff",d.publishAt],["new_request_close",d.requestClosesAt]] as const;
    return entries.map(([id,utc])=>({id,kind:"event_absolute",utc,local:utcToZoned(utc,occurrence.timeZone),
      label:Date.parse(utc)<=now.getTime()?"already_passed":"will_run"}));
  }
  return scheduleClocks({
    meeting: { ...occurrence.localDate, hour: occurrence.start.hour, minute: occurrence.start.minute },
    nowUtc: now.toISOString(),
    timeZone: occurrence.timeZone,
  });
}

export function clockInstant(clocks: readonly ScheduledClock[], id: string): Date {
  const row = clocks.find((clock) => clock.id === id);
  if (!row) {
    throw new Error(`missing clock ${id}`);
  }
  return new Date(row.utc);
}

export function localDateKey(date: CivilDate): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.year}-${pad(date.month)}-${pad(date.day)}`;
}

export function localTimeKey(time: { hour: number; minute: number }): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(time.hour)}:${pad(time.minute)}`;
}

export function parseLocalTime(value: string): { hour: number; minute: number } {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  if (!match) {
    throw new Error(`invalid local time ${value}`);
  }
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

/**
 * Digest of the clocks a revision pins: each clock's id, kind, local time and UTC instant. Labels
 * ("will run", "already passed") depend on when they are viewed, so they are not part of it. A save
 * must present the digest of the preview it was shown, so the preview equals what runs.
 */
export function clockDigest(clocks: readonly ScheduledClock[]): string {
  return canonicalDigest(clocks.map(({ id, kind, local, utc }) => ({ id, kind, local, utc })));
}

export interface OccurrenceChange {
  start?: { hour: number; minute: number };
  venue?: string;
  status: OccurrenceStatus;
  reason: "revised" | "series_change" | "cancelled" | "restored" | "no_meeting" | "no_meeting_cleared";
  freshAnswersFrom?: Date;
}

/**
 * Writes the next revision of a locked Sunday: conditional on the revision and input_version read
 * under the lock (decisions.T2-004 item 3), advancing both, and appending occurrence_revision with the
 * digest of the clocks the new values produce. Returns null if another writer moved the row.
 */
export async function writeOccurrenceRevision(
  tx: Tx,
  tenantId: string,
  occurrence: OccurrenceRecord,
  change: OccurrenceChange,
  recordedBy: string | null,
  now: Date,
): Promise<{ occurrence: OccurrenceRecord; clocks: ScheduledClock[]; digest: string } | null> {
  const next: OccurrenceRecord = {
    ...occurrence,
    start: change.start ?? occurrence.start,
    venue: change.venue ?? occurrence.venue,
    status: change.status,
    revision: occurrence.revision + 1,
    inputVersion: occurrence.inputVersion + 1,
    freshAnswersFrom: change.freshAnswersFrom ?? occurrence.freshAnswersFrom,
  };
  const clocks = occurrenceClocks(next, now);
  const digest = clockDigest(clocks);
  const rows = await tx.query<{ revision: number }>(
    `UPDATE occurrence
     SET start_local = $5::time, venue = $6, status = $7, revision = revision + 1,
         input_version = input_version + 1, fresh_answers_from = $8::timestamptz
     WHERE tenant_id = $1::uuid AND occurrence_id = $2::uuid AND revision = $3 AND input_version = $4
     RETURNING revision`,
    [
      tenantId,
      occurrence.occurrenceId,
      occurrence.revision,
      occurrence.inputVersion,
      localTimeKey(next.start),
      next.venue,
      next.status,
      next.freshAnswersFrom ? next.freshAnswersFrom.toISOString() : null,
    ],
  );
  if (!rows[0]) {
    return null;
  }
  await tx.query(
    `INSERT INTO occurrence_revision
       (tenant_id, occurrence_id, revision, start_local, venue, status, reason, clock_digest, recorded_by, recorded_at)
     VALUES ($1::uuid, $2::uuid, $3, $4::time, $5, $6, $7, $8, $9::uuid, $10::timestamptz)`,
    [
      tenantId,
      occurrence.occurrenceId,
      next.revision,
      localTimeKey(next.start),
      next.venue,
      next.status,
      change.reason,
      digest,
      recordedBy,
      now.toISOString(),
    ],
  );
  return { occurrence: next, clocks, digest };
}

export interface SeriesRevision {
  seriesId: string;
  version: number;
  start: { hour: number; minute: number };
  durationMinutes: number;
  venue: string;
  effectiveFrom: string;
}

/** The series revision in force on a local date: the latest whose effective_from is on or before it. */
export async function seriesRevisionOn(tx: Tx, tenantId: string, seriesId: string, localDate: string): Promise<SeriesRevision | null> {
  const rows = await tx.query<{ version: number; start_local: string; duration_minutes: number; venue: string; effective_from: string }>(
    `SELECT version, to_char(start_local, 'HH24:MI') AS start_local, duration_minutes, venue, effective_from::text
     FROM event_series_revision
     WHERE tenant_id = $1::uuid AND series_id = $2::uuid AND effective_from <= $3::date
     ORDER BY effective_from DESC, version DESC
     LIMIT 1`,
    [tenantId, seriesId, localDate],
  );
  const row = rows[0];
  if (!row) {
    return null;
  }
  return {
    seriesId,
    version: row.version,
    start: parseLocalTime(row.start_local),
    durationMinutes: row.duration_minutes,
    venue: row.venue,
    effectiveFrom: row.effective_from,
  };
}

/**
 * Creates the Sunday for a local date from the series revision in force on that date, with its
 * first occurrence_revision. Idempotent per (series, date). The weekly scheduler (WP-06) owns when
 * this runs; WP-04 owns what it writes.
 */
export async function materializeOccurrence(
  tx: Tx,
  tenantId: string,
  seriesId: string,
  localDate: string,
  occurrenceId: string,
  now: Date,
): Promise<OccurrenceRecord | null> {
  // Share the editor's series-before-occurrence gate. Read date-specific history only after waiting.
  const series = await tx.query<{ series_id: string }>(
    "SELECT series_id::text FROM event_series WHERE tenant_id = $1::uuid AND series_id = $2::uuid FOR UPDATE",
    [tenantId, seriesId],
  );
  if (!series[0]) {
    return null;
  }
  const revision = await seriesRevisionOn(tx, tenantId, seriesId, localDate);
  if (!revision) {
    return null;
  }
  const inserted = await tx.query<{ occurrence_id: string }>(
    `INSERT INTO occurrence (tenant_id, occurrence_id, series_id, local_date, start_local, venue, status, revision)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::date, $5::time, $6, 'scheduled', 1)
     ON CONFLICT (tenant_id, series_id, local_date) DO NOTHING
     RETURNING occurrence_id::text`,
    [tenantId, occurrenceId, seriesId, localDate, localTimeKey(revision.start), revision.venue],
  );
  const id = inserted[0]?.occurrence_id;
  if (!id) {
    const existing = await tx.query<{ occurrence_id: string }>(
      "SELECT occurrence_id::text FROM occurrence WHERE tenant_id = $1::uuid AND series_id = $2::uuid AND local_date = $3::date",
      [tenantId, seriesId, localDate],
    );
    return existing[0] ? readOccurrence(tx, tenantId, existing[0].occurrence_id) : null;
  }
  const occurrence = await readOccurrence(tx, tenantId, id);
  if (!occurrence) {
    return null;
  }
  await tx.query(
    `INSERT INTO occurrence_revision
       (tenant_id, occurrence_id, revision, start_local, venue, status, reason, clock_digest, recorded_by, recorded_at)
     VALUES ($1::uuid, $2::uuid, 1, $3::time, $4, 'scheduled', 'created', $5, NULL, $6::timestamptz)`,
    [tenantId, id, localTimeKey(occurrence.start), occurrence.venue, clockDigest(occurrenceClocks(occurrence, now)), now.toISOString()],
  );
  return occurrence;
}
