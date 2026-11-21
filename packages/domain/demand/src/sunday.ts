/**
 * Changing one Sunday or the regular time (BL-025, BL-026) over Postgres.
 *
 * A Sunday carries a revision; every change writes the next revision with the digest of the clocks
 * it pins, advances input_version, and leaves the history of earlier revisions intact. A save must
 * present the digest of the preview it was shown (the preview equals what runs). Requests on the
 * Sunday are updated here because their state depends on it; notices are queued as outbox intents
 * for WP-06 (cancellations and changed times go at once, even in quiet hours). A lasting change
 * applies from its effective date and never rewrites an earlier Sunday.
 *
 * Decided facts applied: `term.special_sunday`, `clock.resolve_cutoff`/`clock.late_close` move with
 * the start, `clock.quiet_hours`, `rule.served`, `rule.streak_reset`; source defaults kept as
 * defaults: Friday/Saturday clocks do not move (A10), the same seats may change a Sunday or the
 * regular time, no earlier YES survives a restore, no courtesy text for a planned skip.
 */
import { randomUUID } from "node:crypto";
import {
  clockDigest,
  localDateKey,
  localTimeKey,
  lockOccurrence,
  occurrenceClocks,
  parseLocalTime,
  readOccurrence,
  writeOccurrenceRevision,
  utcToZoned,
  zonedToUtc,
  type OccurrenceRecord,
  type ScheduledClock,
} from "@seats/calendar";
import type { Tx } from "@seats/db";
import { canonicalDigest, type AuthorizedContext, type Clock, type CommandEnvelope } from "@seats/shared";
import { z } from "zod";
import { placeholderAnswerDependencies, recomputeSunday, type AnswerDependencies } from "./answers.ts";
import { CAPABILITY } from "./member-facts-placeholder.ts";
import { flagStandingChanges } from "./standing-rides.ts";
import { appendOutbox, beginCommand, lockKey, storeReceipt } from "./receipts.ts";
import { DemandPayloadError } from "./results.ts";

export type SundayRefusal =
  | { family: "forbidden" }
  | { family: "version_conflict"; currentVersion: number }
  | { family: "cutoff_closed"; reason: "occurrence_cancelled" | "no_meeting" | "not_cancelled" | "not_no_meeting" }
  | { family: "known_policy_denial"; reason: "out_of_bounds_cutoff" | "preview_stale" };

export type SundayResult =
  | {
      family: "committed";
      commandId: string;
      occurrenceId: string;
      revision: number;
      clockDigest: string;
      notified: string[];
      awaitingRevalidation: string[];
    }
  | { family: "already_applied"; commandId: string; committedVersion: number }
  | { family: "idempotency_conflict" }
  | SundayRefusal;

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new DemandPayloadError(parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`));
  }
  return parsed.data;
}

const localTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const sundayDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

function isEditor(authorized: AuthorizedContext, tenantContext: string): boolean {
  return tenantContext === authorized.tenantId && authorized.capabilities.includes(CAPABILITY.calendarEditor);
}

/** Riders on this Sunday's requests who still have a live leg: the people a change must reach. */
async function affectedRiders(tx: Tx, tenantId: string, occurrenceId: string): Promise<{ personId: string; awaiting: boolean }[]> {
  const rows = await tx.query<{ person_id: string; awaiting: boolean }>(
    `SELECT rp.person_id::text, bool_or(l.state = 'awaiting_confirmation') AS awaiting
     FROM ride_request r
     JOIN request_person rp ON rp.tenant_id = r.tenant_id AND rp.request_id = r.request_id
     JOIN request_leg l ON l.tenant_id = r.tenant_id AND l.request_id = r.request_id
     WHERE r.tenant_id = $1::uuid AND r.occurrence_id = $2::uuid
       AND l.intent = 'required' AND l.state <> 'cancelled'
     GROUP BY rp.person_id
     ORDER BY rp.person_id`,
    [tenantId, occurrenceId],
  );
  return rows.map((row) => ({ personId: row.person_id, awaiting: row.awaiting }));
}

async function assignedRequests(tx: Tx, tenantId: string, occurrenceId: string): Promise<string[]> {
  const rows = await tx.query<{ request_id: string }>(
    `SELECT DISTINCT r.request_id::text FROM ride_request r
     JOIN request_leg l ON l.tenant_id = r.tenant_id AND l.request_id = r.request_id
     WHERE r.tenant_id = $1::uuid AND r.occurrence_id = $2::uuid AND l.state = 'assigned'
     ORDER BY 1`,
    [tenantId, occurrenceId],
  );
  return rows.map((row) => row.request_id);
}

function withChange(occurrence: OccurrenceRecord, start: { hour: number; minute: number }, venue: string): OccurrenceRecord {
  return { ...occurrence, start, venue };
}

/** Clocks for a proposed time, or null when a Sunday offset would leave the day (out-of-bounds cutoff). */
function proposedClocks(occurrence: OccurrenceRecord, now: Date): ScheduledClock[] | null {
  try {
    return occurrenceClocks(occurrence, now);
  } catch (error) {
    if (error instanceof Error && error.message === "out_of_bounds_cutoff") {
      return null;
    }
    throw error;
  }
}

const previewPayload = z.object({ occurrence_id: z.string().uuid(), start_local: localTime, venue: z.string().trim().min(1) }).strict();

/**
 * BL-025 G2: every clock for the proposed time, labelled will run / already passed / inside quiet
 * hours / leaders handle, the people already on requests for the old time, and the digest a save
 * must present. Read-only.
 */
export async function previewSundayChange(
  tx: Tx,
  authorized: AuthorizedContext,
  input: { tenant_context: string; payload: unknown },
  now: Date,
): Promise<
  | { family: "preview"; revision: number; clocks: ScheduledClock[]; clockDigest: string; alreadyAsked: string[] }
  | { family: "forbidden" }
  | { family: "known_policy_denial"; reason: "out_of_bounds_cutoff" }
> {
  const payload = parse(previewPayload, input.payload);
  if (!isEditor(authorized, input.tenant_context)) {
    return { family: "forbidden" };
  }
  const occurrence = await readOccurrence(tx, authorized.tenantId, payload.occurrence_id);
  if (!occurrence) {
    return { family: "forbidden" };
  }
  const clocks = proposedClocks(withChange(occurrence, parseLocalTime(payload.start_local), payload.venue), now);
  if (!clocks) {
    return { family: "known_policy_denial", reason: "out_of_bounds_cutoff" };
  }
  const asked = await affectedRiders(tx, authorized.tenantId, occurrence.occurrenceId);
  return { family: "preview", revision: occurrence.revision, clocks, clockDigest: clockDigest(clocks), alreadyAsked: asked.map((row) => row.personId) };
}

const revisePayload = z
  .object({ occurrence_id: z.string().uuid(), start_local: localTime, venue: z.string().trim().min(1), preview_digest: z.string().regex(/^[0-9a-f]{64}$/) })
  .strict();

/**
 * BL-025 A1: save a changed time or place for one Sunday. Work built on the old revision is
 * superseded (the outbox intent names the superseded revision so WP-06 withdraws its actions and
 * offers), assigned commitments are listed for revalidation, and every affected rider gets one
 * superseding correction at once.
 */
export async function reviseSunday(
  tx: Tx,
  authorized: AuthorizedContext,
  envelope: CommandEnvelope,
  clock: Clock,
  receivedAt: Date,
  deps: AnswerDependencies = placeholderAnswerDependencies,
): Promise<SundayResult> {
  const kind = "revise_sunday";
  const payload = parse(revisePayload, envelope.payload);
  const frame = await beginCommand<SundayResult>(tx, authorized, envelope, kind, canonicalDigest, () => clock.now().toISOString());
  if (frame.done) {
    return frame.done;
  }
  if (!isEditor(authorized, envelope.tenant_context)) {
    return frame.refuse({ family: "forbidden" });
  }
  const tenantId = authorized.tenantId;
  const occurrence = await lockOccurrence(tx, tenantId, payload.occurrence_id);
  if (!occurrence) {
    return frame.refuse({ family: "forbidden" });
  }
  if (envelope.expected_version !== occurrence.revision) {
    return frame.refuse({ family: "version_conflict", currentVersion: occurrence.revision });
  }
  if (occurrence.status !== "scheduled") {
    return frame.refuse({ family: "cutoff_closed", reason: occurrence.status === "cancelled" ? "occurrence_cancelled" : "no_meeting" });
  }
  const start = parseLocalTime(payload.start_local);
  const clocks = proposedClocks(withChange(occurrence, start, payload.venue), receivedAt);
  if (!clocks) {
    return frame.refuse({ family: "known_policy_denial", reason: "out_of_bounds_cutoff" });
  }
  if (clockDigest(clocks) !== payload.preview_digest) {
    return frame.refuse({ family: "known_policy_denial", reason: "preview_stale" });
  }
  const now = clock.now();
  const materialChange = localTimeKey(start) !== localTimeKey(occurrence.start) || payload.venue !== occurrence.venue;
  const freshAnswersFrom = new Date(Math.max(receivedAt.getTime(), occurrence.freshAnswersFrom?.getTime() ?? 0));
  const written = await writeOccurrenceRevision(tx, tenantId, occurrence, {
    start, venue: payload.venue, status: "scheduled", reason: "revised",
    ...(materialChange ? { freshAnswersFrom } : {}),
  }, authorized.actorId, now);
  if (!written) {
    throw new Error("occurrence moved under its row lock");
  }
  if (materialChange) {
    const recomputed = await recomputeSunday(tx, tenantId, written.occurrence, now, deps, { relevantOnly: true });
    if ("missing" in recomputed) {
      throw new Error("member facts missing for a revised Sunday");
    }
  }
  // BL-023 G1: a participant with no phone is never addressed; their contact is asked to confirm.
  const contacts = await flagStandingChanges(tx, tenantId, occurrence.occurrenceId);
  const riders = (await affectedRiders(tx, tenantId, occurrence.occurrenceId)).map((rider) => ({
    ...rider,
    personId: contacts.get(rider.personId) ?? rider.personId,
    awaiting: contacts.has(rider.personId) ? true : rider.awaiting,
  }));
  const awaitingRevalidation = await assignedRequests(tx, tenantId, occurrence.occurrenceId);
  const timeChanged = localTimeKey(start) !== localTimeKey(occurrence.start);
  const createdAt = now.toISOString();
  await appendOutbox(tx, tenantId, randomUUID(), envelope.command_id, "calendar.sunday_revised", {
    occurrence_id: occurrence.occurrenceId,
    superseded_revision: occurrence.revision,
    revision: written.occurrence.revision,
    previous: { start_local: localTimeKey(occurrence.start), venue: occurrence.venue },
    current: { start_local: localTimeKey(start), venue: payload.venue },
    clock_digest: written.digest,
    // A changed time changes ready and pickup times: sent at once even in quiet hours (`clock.quiet_hours`).
    notify: riders.map((rider) => ({ person_id: rider.personId, supersedes_delivered: true, immediate: timeChanged })),
    // PLACEHOLDER(WP-06 asked receipts): these are relevant re-ask candidates, including earlier YES.
    // WP-06 must filter against actual asked receipts and enforce the normal half-open send windows.
    reask_person_ids: materialChange ? [...new Set(riders.map((rider) => rider.personId))].sort() : [],
    awaiting_revalidation: awaitingRevalidation,
  }, createdAt);
  const result: SundayResult = {
    family: "committed",
    commandId: envelope.command_id,
    occurrenceId: occurrence.occurrenceId,
    revision: written.occurrence.revision,
    clockDigest: written.digest,
    notified: riders.map((rider) => rider.personId),
    awaitingRevalidation,
  };
  await storeReceipt(tx, authorized, envelope.command_id, frame.digest, kind, result, written.occurrence.revision, createdAt);
  return result;
}

/** Cancels every live leg on the Sunday, remembering its state for a later restore, and releases claims. */
async function cancelLegs(tx: Tx, tenantId: string, occurrenceId: string): Promise<string[]> {
  const candidates = await tx.query<{ request_id: string }>(
    `SELECT r.request_id::text FROM ride_request r
     WHERE r.tenant_id = $1::uuid AND r.occurrence_id = $2::uuid
       AND EXISTS (SELECT 1 FROM request_leg l WHERE l.tenant_id = r.tenant_id
         AND l.request_id = r.request_id AND l.intent = 'required' AND l.state <> 'cancelled')
     ORDER BY r.request_id`,
    [tenantId, occurrenceId],
  );
  const versions = new Map<string, number>();
  for (const { request_id: requestId } of candidates) {
    await lockKey(tx, `demand:request:${tenantId}:${requestId}`);
    const [request] = await tx.query<{ version: number }>(
      "SELECT version FROM ride_request WHERE tenant_id = $1::uuid AND request_id = $2::uuid FOR UPDATE",
      [tenantId, requestId],
    );
    if (!request) {
      throw new Error("request disappeared under occurrence lock");
    }
    versions.set(requestId, request.version);
  }
  const changed = await tx.query<{ request_id: string }>(
    `UPDATE request_leg l
     SET pre_cancel_state = l.state, state = 'cancelled', reason_class = 'sunday_cancelled'
     FROM ride_request r
     WHERE r.tenant_id = l.tenant_id AND r.request_id = l.request_id
       AND l.tenant_id = $1::uuid AND r.occurrence_id = $2::uuid
       AND l.intent = 'required' AND l.state <> 'cancelled'
     RETURNING l.request_id::text`,
    [tenantId, occurrenceId],
  );
  await tx.query(
    "UPDATE request_rider_leg SET active = false WHERE tenant_id = $1::uuid AND occurrence_id = $2::uuid AND active",
    [tenantId, occurrenceId],
  );
  const requests = [...new Set(changed.map((row) => row.request_id))].sort();
  for (const requestId of requests) {
    const version = versions.get(requestId);
    const advanced = await tx.query<{ version: number }>(
      `UPDATE ride_request SET version = version + 1
       WHERE tenant_id = $1::uuid AND request_id = $2::uuid AND version = $3 RETURNING version`,
      [tenantId, requestId, version],
    );
    if (!advanced[0]) {
      throw new Error("request version moved under its row lock");
    }
  }
  return requests;
}

/**
 * Puts legs cancelled with their Sunday back: a leg that was with leaders stays with leaders, every
 * other leg needs a fresh answer. Legs released for any other reason stay released.
 */
async function restoreLegs(tx: Tx, tenantId: string, occurrenceId: string): Promise<void> {
  await tx.query(
    `UPDATE request_leg l
     SET state = CASE WHEN l.pre_cancel_state = 'unmet' THEN 'unmet' ELSE 'awaiting_confirmation' END,
         reason_class = NULL, pre_cancel_state = NULL
     FROM ride_request r
     WHERE r.tenant_id = l.tenant_id AND r.request_id = l.request_id
       AND l.tenant_id = $1::uuid AND r.occurrence_id = $2::uuid
       AND l.state = 'cancelled' AND l.reason_class = 'sunday_cancelled'`,
    [tenantId, occurrenceId],
  );
  await tx.query(
    `UPDATE request_rider_leg c SET active = true
     FROM request_leg l
     WHERE l.tenant_id = c.tenant_id AND l.request_id = c.request_id AND l.leg = c.leg
       AND c.tenant_id = $1::uuid AND c.occurrence_id = $2::uuid
       AND l.intent = 'required' AND l.state <> 'cancelled'`,
    [tenantId, occurrenceId],
  );
}

const occurrencePayload = z.object({ occurrence_id: z.string().uuid() }).strict();

/**
 * BL-026 A1: cancel one Sunday. Its legs go inactive, everyone on it gets a cancellation at once
 * despite quiet hours, the Sunday counts as not served for drivers (WP-03 reads the intent), and the
 * series and later Sundays are untouched. Delivery state is kept apart: a failed send never un-cancels.
 */
export async function cancelSunday(tx: Tx, authorized: AuthorizedContext, envelope: CommandEnvelope, clock: Clock): Promise<SundayResult> {
  const kind = "cancel_sunday";
  const payload = parse(occurrencePayload, envelope.payload);
  const frame = await beginCommand<SundayResult>(tx, authorized, envelope, kind, canonicalDigest, () => clock.now().toISOString());
  if (frame.done) {
    return frame.done;
  }
  if (!isEditor(authorized, envelope.tenant_context)) {
    return frame.refuse({ family: "forbidden" });
  }
  const tenantId = authorized.tenantId;
  const occurrence = await lockOccurrence(tx, tenantId, payload.occurrence_id);
  if (!occurrence) {
    return frame.refuse({ family: "forbidden" });
  }
  if (envelope.expected_version !== occurrence.revision) {
    return frame.refuse({ family: "version_conflict", currentVersion: occurrence.revision });
  }
  if (occurrence.status !== "scheduled") {
    return frame.refuse({ family: "cutoff_closed", reason: occurrence.status === "cancelled" ? "occurrence_cancelled" : "no_meeting" });
  }
  const riders = await affectedRiders(tx, tenantId, occurrence.occurrenceId);
  const now = clock.now();
  const written = await writeOccurrenceRevision(tx, tenantId, occurrence, { status: "cancelled", reason: "cancelled" }, authorized.actorId, now);
  if (!written) {
    throw new Error("occurrence moved under its row lock");
  }
  await cancelLegs(tx, tenantId, occurrence.occurrenceId);
  const createdAt = now.toISOString();
  await appendOutbox(tx, tenantId, randomUUID(), envelope.command_id, "calendar.sunday_cancelled", {
    occurrence_id: occurrence.occurrenceId,
    superseded_revision: occurrence.revision,
    revision: written.occurrence.revision,
    served: false,
    notify: riders.map((rider) => ({ person_id: rider.personId, supersedes_delivered: true, immediate: true })),
  }, createdAt);
  const result: SundayResult = {
    family: "committed",
    commandId: envelope.command_id,
    occurrenceId: occurrence.occurrenceId,
    revision: written.occurrence.revision,
    clockDigest: written.digest,
    notified: riders.map((rider) => rider.personId),
    awaitingRevalidation: [],
  };
  await storeReceipt(tx, authorized, envelope.command_id, frame.digest, kind, result, written.occurrence.revision, createdAt);
  return result;
}

/**
 * BL-026 G2: restore a cancelled Sunday. No earlier YES revives (answers received before the restore
 * stop counting), every rider must confirm again, silence after the close leaves them off, a released
 * rider stays released and a return already with leaders stays with them.
 */
export async function restoreSunday(
  tx: Tx,
  authorized: AuthorizedContext,
  envelope: CommandEnvelope,
  clock: Clock,
  receivedAt: Date,
  deps: AnswerDependencies = placeholderAnswerDependencies,
): Promise<SundayResult> {
  const kind = "restore_sunday";
  const payload = parse(occurrencePayload, envelope.payload);
  const frame = await beginCommand<SundayResult>(tx, authorized, envelope, kind, canonicalDigest, () => clock.now().toISOString());
  if (frame.done) {
    return frame.done;
  }
  if (!isEditor(authorized, envelope.tenant_context)) {
    return frame.refuse({ family: "forbidden" });
  }
  const tenantId = authorized.tenantId;
  const occurrence = await lockOccurrence(tx, tenantId, payload.occurrence_id);
  if (!occurrence) {
    return frame.refuse({ family: "forbidden" });
  }
  if (envelope.expected_version !== occurrence.revision) {
    return frame.refuse({ family: "version_conflict", currentVersion: occurrence.revision });
  }
  if (occurrence.status !== "cancelled") {
    return frame.refuse({ family: "cutoff_closed", reason: "not_cancelled" });
  }
  const now = clock.now();
  const written = await writeOccurrenceRevision(
    tx,
    tenantId,
    occurrence,
    { status: "scheduled", reason: "restored", freshAnswersFrom: receivedAt },
    authorized.actorId,
    now,
  );
  if (!written) {
    throw new Error("occurrence moved under its row lock");
  }
  await restoreLegs(tx, tenantId, occurrence.occurrenceId);
  const recomputed = await recomputeSunday(tx, tenantId, written.occurrence, now, deps);
  if ("missing" in recomputed) {
    throw new Error("member facts missing for a restored Sunday");
  }
  const riders = await affectedRiders(tx, tenantId, occurrence.occurrenceId);
  const createdAt = now.toISOString();
  await appendOutbox(tx, tenantId, randomUUID(), envelope.command_id, "calendar.sunday_restored", {
    occurrence_id: occurrence.occurrenceId,
    superseded_revision: occurrence.revision,
    revision: written.occurrence.revision,
    reconfirm_person_ids: riders.map((rider) => rider.personId),
  }, createdAt);
  const result: SundayResult = {
    family: "committed",
    commandId: envelope.command_id,
    occurrenceId: occurrence.occurrenceId,
    revision: written.occurrence.revision,
    clockDigest: written.digest,
    notified: riders.map((rider) => rider.personId),
    awaitingRevalidation: [],
  };
  await storeReceipt(tx, authorized, envelope.command_id, frame.digest, kind, result, written.occurrence.revision, createdAt);
  return result;
}

/**
 * BL-026 A4: mark a planned no-meeting Sunday. No asks or texts exist for it (the audience and
 * request intake refuse a non-scheduled Sunday), any legs on it go inactive, and no courtesy text is
 * sent (source default). Clearing it before anyone was told brings it back on its usual clocks with
 * no correction; Seats never tells anyone about a planned skip, so no correction is ever owed.
 */
export async function setNoMeeting(
  tx: Tx,
  authorized: AuthorizedContext,
  envelope: CommandEnvelope,
  clock: Clock,
  noMeeting: boolean,
): Promise<SundayResult> {
  const kind = noMeeting ? "mark_no_meeting" : "clear_no_meeting";
  const payload = parse(occurrencePayload, envelope.payload);
  const frame = await beginCommand<SundayResult>(tx, authorized, envelope, kind, canonicalDigest, () => clock.now().toISOString());
  if (frame.done) {
    return frame.done;
  }
  if (!isEditor(authorized, envelope.tenant_context)) {
    return frame.refuse({ family: "forbidden" });
  }
  const tenantId = authorized.tenantId;
  const occurrence = await lockOccurrence(tx, tenantId, payload.occurrence_id);
  if (!occurrence) {
    return frame.refuse({ family: "forbidden" });
  }
  if (envelope.expected_version !== occurrence.revision) {
    return frame.refuse({ family: "version_conflict", currentVersion: occurrence.revision });
  }
  if (noMeeting && occurrence.status !== "scheduled") {
    return frame.refuse({ family: "cutoff_closed", reason: occurrence.status === "cancelled" ? "occurrence_cancelled" : "no_meeting" });
  }
  if (!noMeeting && occurrence.status !== "no_meeting") {
    return frame.refuse({ family: "cutoff_closed", reason: "not_no_meeting" });
  }
  const now = clock.now();
  const written = await writeOccurrenceRevision(
    tx,
    tenantId,
    occurrence,
    noMeeting ? { status: "no_meeting", reason: "no_meeting" } : { status: "scheduled", reason: "no_meeting_cleared" },
    authorized.actorId,
    now,
  );
  if (!written) {
    throw new Error("occurrence moved under its row lock");
  }
  if (noMeeting) {
    await cancelLegs(tx, tenantId, occurrence.occurrenceId);
  } else {
    await restoreLegs(tx, tenantId, occurrence.occurrenceId);
  }
  const createdAt = now.toISOString();
  await appendOutbox(tx, tenantId, randomUUID(), envelope.command_id, noMeeting ? "calendar.no_meeting_marked" : "calendar.no_meeting_cleared", {
    occurrence_id: occurrence.occurrenceId,
    superseded_revision: occurrence.revision,
    revision: written.occurrence.revision,
    notify: [],
  }, createdAt);
  const result: SundayResult = {
    family: "committed",
    commandId: envelope.command_id,
    occurrenceId: occurrence.occurrenceId,
    revision: written.occurrence.revision,
    clockDigest: written.digest,
    notified: [],
    awaitingRevalidation: [],
  };
  await storeReceipt(tx, authorized, envelope.command_id, frame.digest, kind, result, written.occurrence.revision, createdAt);
  return result;
}

const seriesPayload = z
  .object({ series_id: z.string().uuid(), effective_from: sundayDate, start_local: localTime, venue: z.string().trim().min(1) })
  .strict();

/**
 * BL-025 G3: a lasting change to the regular time from a Sunday. It is a series edit: a new series
 * revision from its effective date, so earlier Sundays keep their recorded time; Sundays on or after
 * it that already exist are revised as in A1, and each affected person gets one correction overall.
 * expected_version is the series version.
 */
export async function changeSeriesFrom(
  tx: Tx,
  authorized: AuthorizedContext,
  envelope: CommandEnvelope,
  clock: Clock,
  deps: AnswerDependencies = placeholderAnswerDependencies,
): Promise<
  | { family: "committed"; commandId: string; seriesVersion: number; revisedOccurrences: string[]; notified: string[] }
  | { family: "already_applied"; commandId: string; committedVersion: number }
  | { family: "idempotency_conflict" }
  | { family: "forbidden" }
  | { family: "version_conflict"; currentVersion: number }
  | { family: "known_policy_denial"; reason: "out_of_bounds_cutoff" | "not_a_sunday" | "effective_date_elapsed" }
> {
  type Result = Awaited<ReturnType<typeof changeSeriesFrom>>;
  const kind = "change_series";
  const payload = parse(seriesPayload, envelope.payload);
  const frame = await beginCommand<Result>(tx, authorized, envelope, kind, canonicalDigest, () => clock.now().toISOString());
  if (frame.done) {
    return frame.done;
  }
  if (!isEditor(authorized, envelope.tenant_context)) {
    return frame.refuse({ family: "forbidden" });
  }
  const tenantId = authorized.tenantId;
  const series = await tx.query<{ version: number; duration_minutes: number; start_local: string; timezone: string }>(
    `SELECT s.version, s.duration_minutes, s.start_local::text, t.timezone FROM event_series s
     JOIN tenant t ON t.tenant_id = s.tenant_id
     WHERE s.tenant_id = $1::uuid AND s.series_id = $2::uuid FOR UPDATE OF s`,
    [tenantId, payload.series_id],
  );
  const current = series[0];
  if (!current) {
    return frame.refuse({ family: "forbidden" });
  }
  if (envelope.expected_version !== current.version) {
    return frame.refuse({ family: "version_conflict", currentVersion: current.version });
  }
  const effective = new Date(`${payload.effective_from}T12:00:00Z`);
  if (Number.isNaN(effective.getTime()) || effective.getUTCDay() !== 0) {
    return frame.refuse({ family: "known_policy_denial", reason: "not_a_sunday" });
  }
  let now = clock.now();
  // Refuse backdated history even if that Sunday's occurrence has not been materialized yet.
  const currentStart = parseLocalTime(current.start_local.slice(0, 5));
  const effectiveStart = Date.parse(zonedToUtc({
    year: effective.getUTCFullYear(), month: effective.getUTCMonth() + 1, day: effective.getUTCDate(), ...currentStart,
  }, current.timezone));
  const elapsed = (at: Date) => {
    const today = localDateKey(utcToZoned(at.toISOString(), current.timezone));
    return payload.effective_from < today || (payload.effective_from === today && at.getTime() >= effectiveStart);
  };
  if (elapsed(now)) {
    return frame.refuse({ family: "known_policy_denial", reason: "effective_date_elapsed" });
  }
  const start = parseLocalTime(payload.start_local);
  const later = await tx.query<{ occurrence_id: string }>(
    `SELECT occurrence_id::text FROM occurrence
     WHERE tenant_id = $1::uuid AND series_id = $2::uuid AND local_date >= $3::date AND status = 'scheduled'
     ORDER BY occurrence_id`,
    [tenantId, payload.series_id, payload.effective_from],
  );
  const locked: OccurrenceRecord[] = [];
  for (const row of later) {
    const occurrence = await lockOccurrence(tx, tenantId, row.occurrence_id);
    // Selection is only a candidate list: cancel/no-meeting can commit before this row lock.
    // Lasting edits touch scheduled Sundays only; restoration requires its ordinary command.
    if (occurrence?.status === "scheduled") {
      if (now.getTime() >= Date.parse(zonedToUtc({ ...occurrence.localDate, ...occurrence.start }, occurrence.timeZone))) {
        return frame.refuse({ family: "known_policy_denial", reason: "effective_date_elapsed" });
      }
      if (!proposedClocks(withChange(occurrence, start, payload.venue), now)) {
        return frame.refuse({ family: "known_policy_denial", reason: "out_of_bounds_cutoff" });
      }
      locked.push(occurrence);
    }
  }
  // The series and occurrence locks can wait across a boundary; use a fresh commit-side clock.
  now = clock.now();
  if (elapsed(now) || locked.some((occurrence) => now.getTime() >= Date.parse(zonedToUtc({ ...occurrence.localDate, ...occurrence.start }, occurrence.timeZone)))) {
    return frame.refuse({ family: "known_policy_denial", reason: "effective_date_elapsed" });
  }
  const version = current.version + 1;
  const moved = await tx.query<{ version: number }>(
    `UPDATE event_series SET version = $4, start_local = $5::time, venue = $6, effective_from = $3::date
     WHERE tenant_id = $1::uuid AND series_id = $2::uuid AND version = $7
     RETURNING version`,
    [tenantId, payload.series_id, payload.effective_from, version, payload.start_local, payload.venue, current.version],
  );
  if (!moved[0]) {
    throw new Error("series moved under its row lock");
  }
  await tx.query(
    `INSERT INTO event_series_revision
       (tenant_id, series_id, version, start_local, duration_minutes, venue, effective_from, recorded_by, recorded_at)
     VALUES ($1::uuid, $2::uuid, $3, $4::time, $5, $6, $7::date, $8::uuid, $9::timestamptz)`,
    [tenantId, payload.series_id, version, payload.start_local, current.duration_minutes, payload.venue, payload.effective_from, authorized.actorId, now.toISOString()],
  );
  const revised: string[] = [];
  const people = new Set<string>();
  const reasks: { occurrence_id: string; revision: number; person_ids: string[] }[] = [];
  for (const occurrence of locked) {
    const materialChange = localTimeKey(start) !== localTimeKey(occurrence.start) || payload.venue !== occurrence.venue;
    const written = await writeOccurrenceRevision(tx, tenantId, occurrence, {
      start, venue: payload.venue, status: "scheduled", reason: "series_change",
      ...(materialChange ? { freshAnswersFrom: new Date(Math.max(now.getTime(), occurrence.freshAnswersFrom?.getTime() ?? 0)) } : {}),
    }, authorized.actorId, now);
    if (!written) {
      throw new Error("occurrence moved under its row lock");
    }
    revised.push(occurrence.occurrenceId);
    if (materialChange) {
      const recomputed = await recomputeSunday(tx, tenantId, written.occurrence, now, deps, { relevantOnly: true });
      if ("missing" in recomputed) throw new Error("member facts missing for a revised Sunday");
    }
    const contacts = await flagStandingChanges(tx, tenantId, occurrence.occurrenceId);
    const recipients = new Set<string>();
    for (const rider of await affectedRiders(tx, tenantId, occurrence.occurrenceId)) {
      const recipient = contacts.get(rider.personId) ?? rider.personId;
      people.add(recipient);
      recipients.add(recipient);
    }
    if (materialChange) reasks.push({ occurrence_id: occurrence.occurrenceId, revision: written.occurrence.revision, person_ids: [...recipients].sort() });
  }
  const notified = [...people].sort();
  const createdAt = now.toISOString();
  await appendOutbox(tx, tenantId, randomUUID(), envelope.command_id, "calendar.series_changed", {
    series_id: payload.series_id,
    series_version: version,
    effective_from: payload.effective_from,
    current: { start_local: payload.start_local, venue: payload.venue },
    revised_occurrences: revised,
    // WP06 filters these candidates by asked receipts and each occurrence's original send windows.
    reask_candidates: reasks,
    notify: notified.map((personId) => ({ person_id: personId, supersedes_delivered: true, immediate: true })),
  }, createdAt);
  const result = { family: "committed" as const, commandId: envelope.command_id, seriesVersion: version, revisedOccurrences: revised, notified };
  await storeReceipt(tx, authorized, envelope.command_id, frame.digest, kind, result, version, createdAt);
  return result;
}

const undeliveredPayload = z.object({ occurrence_id: z.string().uuid(), person_id: z.string().uuid() }).strict();

/** BL-026 A3: a cancellation that failed to reach someone is a named leader exception; the Sunday stays cancelled. */
export async function recordCancellationUndelivered(
  tx: Tx,
  authorized: AuthorizedContext,
  envelope: CommandEnvelope,
  clock: Clock,
): Promise<{ family: "committed"; created: boolean } | { family: "forbidden" }> {
  if (envelope.tenant_context !== authorized.tenantId || !authorized.capabilities.includes(CAPABILITY.messagingWorker)) {
    return { family: "forbidden" };
  }
  const payload = parse(undeliveredPayload, envelope.payload);
  const occurrence = await lockOccurrence(tx, authorized.tenantId, payload.occurrence_id);
  if (!occurrence || occurrence.status !== "cancelled") {
    return { family: "forbidden" };
  }
  const inserted = await tx.query(
    `INSERT INTO leader_call_item (tenant_id, item_id, occurrence_id, person_id, reason, created_at)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'cancellation_undelivered', $5::timestamptz)
     ON CONFLICT (tenant_id, occurrence_id, person_id, reason) DO NOTHING
     RETURNING item_id`,
    [authorized.tenantId, randomUUID(), payload.occurrence_id, payload.person_id, clock.now().toISOString()],
  );
  return { family: "committed", created: inserted.length > 0 };
}

export interface CalendarEntry {
  occurrenceId: string;
  localDate: string;
  status: "scheduled" | "cancelled" | "no_meeting";
  /** Member-facing label (BL-026 A4 "No ward meeting"); null for an ordinary Sunday. */
  label: "No ward meeting" | "Cancelled" | null;
  start: string;
  venue: string;
  revision: number;
}

/** The ward calendar between two local dates, for any member. */
export async function readCalendar(tx: Tx, authorized: AuthorizedContext, from: string, to: string): Promise<CalendarEntry[] | null> {
  if (!authorized.capabilities.includes(CAPABILITY.member) && !authorized.capabilities.includes(CAPABILITY.calendarEditor)) {
    return null;
  }
  const rows = await tx.query<{ occurrence_id: string }>(
    `SELECT occurrence_id::text FROM occurrence
     WHERE tenant_id = $1::uuid AND local_date BETWEEN $2::date AND $3::date
     ORDER BY local_date`,
    [authorized.tenantId, from, to],
  );
  const entries: CalendarEntry[] = [];
  for (const row of rows) {
    const occurrence = await readOccurrence(tx, authorized.tenantId, row.occurrence_id);
    if (!occurrence) {
      continue;
    }
    entries.push({
      occurrenceId: occurrence.occurrenceId,
      localDate: localDateKey(occurrence.localDate),
      status: occurrence.status,
      label: occurrence.status === "no_meeting" ? "No ward meeting" : occurrence.status === "cancelled" ? "Cancelled" : null,
      start: localTimeKey(occurrence.start),
      venue: occurrence.venue,
      revision: occurrence.revision,
    });
  }
  return entries;
}

/** Payload checks for routes: each throws DemandPayloadError before any database work (card addition 012). */
export const checkSundayPayload = {
  preview(value: unknown): void {
    parse(previewPayload, value);
  },
  revise(value: unknown): void {
    parse(revisePayload, value);
  },
  occurrence(value: unknown): void {
    parse(occurrencePayload, value);
  },
  series(value: unknown): void {
    parse(seriesPayload, value);
  },
};
