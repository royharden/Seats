/**
 * Standing rides for someone who cannot use personal SMS (BL-023) over Postgres.
 *
 * Decided facts applied: A §I (a person with no phone can have a standing pickup; others reconfirm
 * weekly), `clock.standing_review` (reconfirmed with the named contact every eight weeks), R2#10
 * (leaders cover an unavailable contact by hand), `people.enrollment`, `consent.before_text`.
 * Source defaults kept as defaults, not Roy decisions: a lapsed review stops automatic booking and
 * leaders see "unconfirmed standing" and phone; an unconfirmed changed pickup stays on the plan,
 * flagged "changed time not confirmed"; a chase seat may record the contact's phoned answer; the
 * contact does not get the Saturday ask. Nothing here ever addresses a text to a participant who has
 * no phone: every intent names the contact.
 */
import { randomUUID } from "node:crypto";
import { addCivilDays, advanceInputVersion, localDateKey, lockOccurrence, utcToZoned, zonedToUtc, type OccurrenceRecord } from "@seats/calendar";
import { usableContact } from "@seats/consent";
import type { Tx } from "@seats/db";
import { canonicalDigest, type AuthorizedContext, type Clock, type CommandEnvelope } from "@seats/shared";
import { z } from "zod";
import { CAPABILITY, type MemberFactSource } from "./member-facts-placeholder.ts";
import { integratedAgeFacts } from "./people-adapter.ts";
import { appendOutbox, beginCommand, lockKey, storeReceipt } from "./receipts.ts";
import { DemandPayloadError } from "./results.ts";
import { advanceRequestVersion } from "./request-version.ts";

const REVIEW_DAYS = 56;

export type StandingRefusal =
  | { family: "forbidden" }
  | { family: "version_conflict"; currentVersion: number }
  | { family: "missing_fact"; fact: "member_facts" }
  | { family: "known_policy_denial"; reason: "not_a_sunday" | "standing_stopped" | "past_sunday" };

export type StandingResult =
  | { family: "committed"; commandId: string; standingId: string; committedVersion: number; reviewDue: string; stopped: boolean }
  | { family: "already_applied"; commandId: string; committedVersion: number }
  | { family: "idempotency_conflict" }
  | StandingRefusal;

export interface StandingDependencies {
  facts: MemberFactSource;
}

export const placeholderStandingDependencies: StandingDependencies = { facts: integratedAgeFacts };

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new DemandPayloadError(parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`));
  }
  return parsed.data;
}

const sundayDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

function isSunday(value: string): boolean {
  const date = new Date(`${value}T12:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.getUTCDay() === 0 && date.toISOString().slice(0, 10) === value;
}

function plusDays(value: string, days: number): string {
  const [year, month, day] = value.split("-").map(Number) as [number, number, number];
  return localDateKey(addCivilDays({ year, month, day }, days));
}

/** The ward-local date of an instant. */
async function localToday(tx: Tx, tenantId: string, at: Date): Promise<string> {
  const rows = await tx.query<{ timezone: string }>("SELECT timezone FROM tenant WHERE tenant_id = $1::uuid", [tenantId]);
  const local = utcToZoned(at.toISOString(), rows[0]?.timezone ?? "America/New_York");
  return localDateKey(local);
}

interface StandingRow extends Record<string, unknown> {
  standing_id: string;
  series_id: string;
  participant_id: string;
  contact_id: string;
  enrolled_by: string;
  address_line: string;
  outbound: "required" | "declined";
  return_leg: "required" | "declined";
  since: string;
  review_due: string;
  version: number;
  stopped_at: Date | null;
}

async function lockStanding(tx: Tx, tenantId: string, standingId: string): Promise<StandingRow | null> {
  const rows = await tx.query<StandingRow>(
    `SELECT standing_id::text, series_id::text, participant_id::text, contact_id::text, enrolled_by::text, address_line,
            outbound, return_leg, since::text, review_due::text, version, stopped_at
     FROM standing_ride WHERE tenant_id = $1::uuid AND standing_id = $2::uuid FOR UPDATE`,
    [tenantId, standingId],
  );
  return rows[0] ?? null;
}

async function advanceStanding(tx: Tx, tenantId: string, row: StandingRow, set: string, params: unknown[]): Promise<number> {
  const updated = await tx.query<{ version: number }>(
    `UPDATE standing_ride SET version = version + 1${set}
     WHERE tenant_id = $1::uuid AND standing_id = $2::uuid AND version = $3
     RETURNING version`,
    [tenantId, row.standing_id, row.version, ...params],
  );
  const next = updated[0]?.version;
  if (next === undefined) {
    throw new Error("standing ride moved under its row lock");
  }
  return next;
}

/** Withdraws the legs of a booked request (contact left the Sunday out or stopped the ride). */
async function withdrawBooking(tx: Tx, tenantId: string, requestId: string): Promise<void> {
  await tx.query(
    `UPDATE request_leg SET state = 'cancelled', reason_class = 'withdrawn'
     WHERE tenant_id = $1::uuid AND request_id = $2::uuid AND intent = 'required' AND state <> 'cancelled'`,
    [tenantId, requestId],
  );
  await tx.query("UPDATE request_rider_leg SET active = false WHERE tenant_id = $1::uuid AND request_id = $2::uuid", [tenantId, requestId]);
  await advanceRequestVersion(tx, tenantId, requestId);
}

function committed(commandId: string, row: StandingRow, version: number, reviewDue: string, stopped: boolean): StandingResult {
  return { family: "committed", commandId, standingId: row.standing_id, committedVersion: version, reviewDue, stopped };
}

const enrollPayload = z
  .object({
    series_id: z.string().uuid(),
    participant_id: z.string().uuid(),
    contact_id: z.string().uuid(),
    since: sundayDate,
    address_line: z.string().trim().min(1),
    outbound: z.enum(["required", "declined"]),
    return: z.enum(["required", "declined"]),
  })
  .strict();

/** An enrollment coordinator opens a standing ride with exactly one named contact. Review due eight weeks on. */
export async function enrollStanding(
  tx: Tx,
  authorized: AuthorizedContext,
  envelope: CommandEnvelope,
  clock: Clock,
  deps: StandingDependencies = placeholderStandingDependencies,
): Promise<StandingResult> {
  const kind = "enroll_standing";
  const payload = parse(enrollPayload, envelope.payload);
  if (payload.participant_id === payload.contact_id) {
    throw new DemandPayloadError(["contact_id: the contact is another person"]);
  }
  if (payload.outbound === "declined" && payload.return === "declined") {
    throw new DemandPayloadError(["legs: at least one leg is required"]);
  }
  const frame = await beginCommand<StandingResult>(tx, authorized, envelope, kind, canonicalDigest, () => clock.now().toISOString());
  if (frame.done) {
    return frame.done;
  }
  const tenantId = authorized.tenantId;
  if (envelope.tenant_context !== tenantId || !authorized.capabilities.includes(CAPABILITY.enrollmentCoordinator)) {
    return frame.refuse({ family: "forbidden" });
  }
  if (!isSunday(payload.since)) {
    return frame.refuse({ family: "known_policy_denial", reason: "not_a_sunday" });
  }
  if (envelope.expected_version !== 0) {
    return frame.refuse({ family: "version_conflict", currentVersion: 0 });
  }
  const facts = await deps.facts.read(tx, tenantId, [payload.participant_id, payload.contact_id], payload.since);
  if (!facts.has(payload.participant_id) || !facts.has(payload.contact_id)) {
    return frame.refuse({ family: "missing_fact", fact: "member_facts" });
  }
  const series = await tx.query("SELECT 1 FROM event_series WHERE tenant_id = $1::uuid AND series_id = $2::uuid", [tenantId, payload.series_id]);
  if (series.length === 0) {
    return frame.refuse({ family: "forbidden" });
  }
  const reviewDue = plusDays(payload.since, REVIEW_DAYS);
  const now = clock.now().toISOString();
  // Card addition 012: the server generates the id of a new row.
  const standingId = randomUUID();
  await tx.query(
    `INSERT INTO standing_ride
       (tenant_id, standing_id, series_id, participant_id, contact_id, enrolled_by, address_line, outbound, return_leg,
        since, review_due, version, created_at)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6::uuid, $7, $8, $9, $10::date, $11::date, 1, $12::timestamptz)`,
    [
      tenantId,
      standingId,
      payload.series_id,
      payload.participant_id,
      payload.contact_id,
      authorized.actorId,
      payload.address_line,
      payload.outbound,
      payload.return,
      payload.since,
      reviewDue,
      now,
    ],
  );
  const result: StandingResult = {
    family: "committed",
    commandId: envelope.command_id,
    standingId,
    committedVersion: 1,
    reviewDue,
    stopped: false,
  };
  await storeReceipt(tx, authorized, envelope.command_id, frame.digest, kind, result, 1, now);
  return result;
}

const contactPayload = z
  .object({
    standing_id: z.string().uuid(),
    action: z.enum(["leave_out", "confirm_review", "stop"]),
    local_date: sundayDate.optional(),
    source: z.enum(["web", "sms", "phoned"]),
    /** Set only when a chase seat records the contact's phoned answer. */
    on_behalf_of: z.string().uuid().optional(),
  })
  .strict();

/**
 * The contact acts on the standing ride (BL-023 A1, A3, A5): leave out one Sunday, confirm the
 * review, or stop. A chase seat may record the contact's phoned answer under their own name. Anyone
 * else, including the participant, is refused: the record changes only through its contact.
 */
export async function contactStandingAction(
  tx: Tx,
  authorized: AuthorizedContext,
  envelope: CommandEnvelope,
  clock: Clock,
  receivedAt: Date,
): Promise<StandingResult> {
  const kind = "standing_contact_action";
  const payload = parse(contactPayload, envelope.payload);
  if (payload.action === "leave_out" && !payload.local_date) {
    throw new DemandPayloadError(["local_date: required to leave out a Sunday"]);
  }
  const frame = await beginCommand<StandingResult>(tx, authorized, envelope, kind, canonicalDigest, () => clock.now().toISOString());
  if (frame.done) {
    return frame.done;
  }
  const tenantId = authorized.tenantId;
  if (envelope.tenant_context !== tenantId) {
    return frame.refuse({ family: "forbidden" });
  }
  // Booking takes this same series gate before any occurrence/standing row lock.
  // Then take occurrences in canonical order before the standing row, avoiding inversion.
  const located = await tx.query<{ series_id: string }>(
    "SELECT series_id::text FROM standing_ride WHERE tenant_id = $1::uuid AND standing_id = $2::uuid",
    [tenantId, payload.standing_id],
  );
  const seriesId = located[0]?.series_id;
  if (!seriesId) return frame.refuse({ family: "forbidden" });
  await lockKey(tx, `demand:standing-series:${tenantId}:${seriesId}`);
  const today = await localToday(tx, tenantId, clock.now());
  const affected = await tx.query<{ occurrence_id: string }>(
    `SELECT occurrence_id::text FROM occurrence WHERE tenant_id = $1::uuid AND series_id = $2::uuid
     AND local_date >= $3::date AND ($4::date IS NULL OR local_date = $4::date) ORDER BY occurrence_id`,
    [tenantId, seriesId, today, payload.action === "leave_out" ? payload.local_date : null],
  );
  const lockedOccurrences = new Map<string, OccurrenceRecord>();
  for (const candidate of payload.action === "confirm_review" ? [] : affected) {
    const occurrence = await lockOccurrence(tx, tenantId, candidate.occurrence_id);
    if (occurrence) lockedOccurrences.set(occurrence.occurrenceId, occurrence);
  }
  const row = await lockStanding(tx, tenantId, payload.standing_id);
  if (!row) {
    return frame.refuse({ family: "forbidden" });
  }
  const phoned = payload.source === "phoned";
  const byContact = !phoned && authorized.actorId === row.contact_id && payload.on_behalf_of === undefined;
  const byChaseSeat = phoned && authorized.capabilities.includes(CAPABILITY.chaseSeat) && payload.on_behalf_of === row.contact_id;
  if (!byContact && !byChaseSeat) {
    return frame.refuse({ family: "forbidden" });
  }
  if (envelope.expected_version !== row.version) {
    return frame.refuse({ family: "version_conflict", currentVersion: row.version });
  }
  if (row.stopped_at) {
    return frame.refuse({ family: "known_policy_denial", reason: "standing_stopped" });
  }
  const createdAt = clock.now().toISOString();
  let reviewDue = row.review_due;
  let stopped = false;
  let version: number;
  if (payload.action === "leave_out") {
    const date = payload.local_date ?? "";
    if (!isSunday(date)) {
      return frame.refuse({ family: "known_policy_denial", reason: "not_a_sunday" });
    }
    if (date < today) {
      return frame.refuse({ family: "known_policy_denial", reason: "past_sunday" });
    }
    if ([...lockedOccurrences.values()].some((occurrence) =>
      clock.now().getTime() >= Date.parse(zonedToUtc({ ...occurrence.localDate, ...occurrence.start }, occurrence.timeZone)))) {
      return frame.refuse({ family: "known_policy_denial", reason: "past_sunday" });
    }
    await tx.query(
      `INSERT INTO standing_exclusion (tenant_id, standing_id, local_date, recorded_by, recorded_at)
       VALUES ($1::uuid, $2::uuid, $3::date, $4::uuid, $5::timestamptz) ON CONFLICT DO NOTHING`,
      [tenantId, row.standing_id, date, authorized.actorId, receivedAt.toISOString()],
    );
    const booked = await tx.query<{ occurrence_id: string; request_id: string }>(
      `SELECT b.occurrence_id::text, b.request_id::text FROM standing_booking b
       JOIN occurrence o ON o.tenant_id = b.tenant_id AND o.occurrence_id = b.occurrence_id
       WHERE b.tenant_id = $1::uuid AND b.standing_id = $2::uuid AND o.local_date = $3::date AND b.outcome = 'booked'`,
      [tenantId, row.standing_id, date],
    );
    for (const booking of booked) {
      const occurrence = lockedOccurrences.get(booking.occurrence_id);
      if (!occurrence || clock.now().getTime() >= Date.parse(zonedToUtc({ ...occurrence.localDate, ...occurrence.start }, occurrence.timeZone))) continue;
      await withdrawBooking(tx, tenantId, booking.request_id);
      if (await advanceInputVersion(tx, tenantId, occurrence) === null) throw new Error("occurrence moved under its row lock");
      await tx.query(
        `UPDATE standing_booking SET outcome = 'excluded', request_id = NULL, decided_at = $4::timestamptz
         WHERE tenant_id = $1::uuid AND standing_id = $2::uuid AND occurrence_id = $3::uuid`,
        [tenantId, row.standing_id, booking.occurrence_id, createdAt],
      );
    }
    version = await advanceStanding(tx, tenantId, row, "", []);
    await appendOutbox(tx, tenantId, randomUUID(), envelope.command_id, "demand.standing_left_out", {
      standing_id: row.standing_id,
      local_date: date,
      withdrawn_requests: booked.map((booking) => booking.request_id),
    }, createdAt);
  } else if (payload.action === "confirm_review") {
    // The review date moves forward from whichever is later: the due date or the day it was confirmed.
    const base = today > row.review_due ? today : row.review_due;
    reviewDue = plusDays(base, REVIEW_DAYS);
    await tx.query(
      `INSERT INTO standing_review
         (tenant_id, review_id, standing_id, confirmed_by, recorded_by, source, confirmed_at, previous_due, next_due)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6, $7::timestamptz, $8::date, $9::date)`,
      [tenantId, randomUUID(), row.standing_id, row.contact_id, authorized.actorId, payload.source, receivedAt.toISOString(), row.review_due, reviewDue],
    );
    version = await advanceStanding(tx, tenantId, row, ", review_due = $4::date", [reviewDue]);
  } else {
    stopped = true;
    version = await advanceStanding(tx, tenantId, row, ", stopped_at = $4::timestamptz, stopped_by = $5::uuid", [
      receivedAt.toISOString(),
      row.contact_id,
    ]);
    // Future bookings stop; past rides stay as history.
    const future = await tx.query<{ occurrence_id: string; request_id: string }>(
      `SELECT b.occurrence_id::text, b.request_id::text FROM standing_booking b
       JOIN occurrence o ON o.tenant_id = b.tenant_id AND o.occurrence_id = b.occurrence_id
       WHERE b.tenant_id = $1::uuid AND b.standing_id = $2::uuid AND o.local_date >= $3::date AND b.outcome = 'booked'`,
      [tenantId, row.standing_id, today],
    );
    const withdrawn: string[] = [];
    for (const booking of future) {
      const occurrence = lockedOccurrences.get(booking.occurrence_id);
      if (!occurrence || clock.now().getTime() >= Date.parse(zonedToUtc({ ...occurrence.localDate, ...occurrence.start }, occurrence.timeZone))) continue;
      await withdrawBooking(tx, tenantId, booking.request_id);
      if (await advanceInputVersion(tx, tenantId, occurrence) === null) throw new Error("occurrence moved under its row lock");
      withdrawn.push(booking.request_id);
      await tx.query(
        `UPDATE standing_booking SET outcome = 'stopped', request_id = NULL, decided_at = $4::timestamptz
         WHERE tenant_id = $1::uuid AND standing_id = $2::uuid AND occurrence_id = $3::uuid`,
        [tenantId, row.standing_id, booking.occurrence_id, createdAt],
      );
    }
    await appendOutbox(tx, tenantId, randomUUID(), envelope.command_id, "demand.standing_stopped", {
      standing_id: row.standing_id,
      withdrawn_requests: withdrawn,
    }, createdAt);
  }
  const result = committed(envelope.command_id, row, version, reviewDue, stopped);
  await storeReceipt(tx, authorized, envelope.command_id, frame.digest, kind, result, version, createdAt);
  return result;
}

const messagePayload = z
  .object({
    standing_id: z.string().uuid(),
    sender_person_id: z.string().uuid().nullable(),
    intent: z.enum(["leave_out", "confirm_review", "stop", "other"]),
    local_date: sundayDate.optional(),
  })
  .strict();

/**
 * BL-023 A2: an inbound text about a standing ride. Only the named contact's text acts (WP-06 then
 * calls contactStandingAction as the contact); anyone else's changes nothing, does not make them a
 * contact, and gets a neutral reply.
 */
export async function screenStandingMessage(
  tx: Tx,
  authorized: AuthorizedContext,
  envelope: CommandEnvelope,
): Promise<{ family: "from_contact"; contactId: string } | { family: "ignored"; reply: "neutral" } | { family: "forbidden" }> {
  if (envelope.tenant_context !== authorized.tenantId || !authorized.capabilities.includes(CAPABILITY.messagingWorker)) {
    return { family: "forbidden" };
  }
  const payload = parse(messagePayload, envelope.payload);
  const rows = await tx.query<{ contact_id: string; stopped: boolean }>(
    "SELECT contact_id::text, stopped_at IS NOT NULL AS stopped FROM standing_ride WHERE tenant_id = $1::uuid AND standing_id = $2::uuid",
    [authorized.tenantId, payload.standing_id],
  );
  const row = rows[0];
  if (!row || row.stopped || payload.sender_person_id !== row.contact_id || payload.intent === "other") {
    return { family: "ignored", reply: "neutral" };
  }
  return { family: "from_contact", contactId: row.contact_id };
}

export interface BookingOutcome {
  standingId: string;
  outcome: "booked" | "excluded" | "unconfirmed_standing" | "stopped" | "already_holds_leg";
  requestId: string | null;
}

/**
 * The weekly booking step for one Sunday (worker capability). Each standing ride on the Sunday's
 * series gets that Sunday's own state, once: left out by the contact, stopped, unconfirmed after a
 * lapsed review (a leader call item; nothing deleted), or booked as a request. A participant with no
 * phone is booked confirmed through the contact (phase "standing"); anyone with a phone still answers
 * the Saturday ask like other riders.
 */
export async function bookStandingForSunday(
  tx: Tx,
  authorized: AuthorizedContext,
  occurrenceId: string,
  clock: Clock,
  deps: StandingDependencies = placeholderStandingDependencies,
): Promise<{ family: "committed"; outcomes: BookingOutcome[] } | { family: "forbidden" } | { family: "missing_fact"; fact: "member_facts" }> {
  if (!authorized.capabilities.includes(CAPABILITY.weeklyClose)) {
    return { family: "forbidden" };
  }
  const tenantId = authorized.tenantId;
  const located = await tx.query<{ series_id: string }>(
    "SELECT series_id::text FROM occurrence WHERE tenant_id = $1::uuid AND occurrence_id = $2::uuid",
    [tenantId, occurrenceId],
  );
  const seriesId = located[0]?.series_id;
  if (!seriesId) return { family: "committed", outcomes: [] };
  await lockKey(tx, `demand:standing-series:${tenantId}:${seriesId}`);
  const occurrence = await lockOccurrence(tx, tenantId, occurrenceId);
  if (!occurrence || occurrence.status !== "scheduled") {
    return { family: "committed", outcomes: [] };
  }
  const date = localDateKey(occurrence.localDate);
  const rides = await tx.query<StandingRow & { decided: boolean; excluded: boolean }>(
    `SELECT s.standing_id::text, s.series_id::text, s.participant_id::text, s.contact_id::text, s.enrolled_by::text,
            s.address_line, s.outbound, s.return_leg, s.since::text, s.review_due::text, s.version, s.stopped_at,
            EXISTS (SELECT 1 FROM standing_booking b WHERE b.tenant_id = s.tenant_id AND b.standing_id = s.standing_id
                    AND b.occurrence_id = $3::uuid) AS decided,
            EXISTS (SELECT 1 FROM standing_exclusion e WHERE e.tenant_id = s.tenant_id AND e.standing_id = s.standing_id
                    AND e.local_date = $4::date) AS excluded
     FROM standing_ride s
     WHERE s.tenant_id = $1::uuid AND s.series_id = $2::uuid AND s.since <= $4::date
     ORDER BY s.standing_id
     FOR UPDATE OF s`,
    [tenantId, occurrence.seriesId, occurrence.occurrenceId, date],
  );
  const facts = await deps.facts.read(tx, tenantId, rides.map((ride) => ride.participant_id), date);
  if (rides.some((ride) => !facts.has(ride.participant_id))) {
    return { family: "missing_fact", fact: "member_facts" };
  }
  const now = clock.now().toISOString();
  const outcomes: BookingOutcome[] = [];
  for (const ride of rides) {
    if (ride.decided) {
      continue;
    }
    let outcome: BookingOutcome["outcome"];
    let requestId: string | null = null;
    if (ride.stopped_at) {
      outcome = "stopped";
    } else if (ride.excluded) {
      outcome = "excluded";
    } else if (date > ride.review_due) {
      outcome = "unconfirmed_standing";
      await tx.query(
        `INSERT INTO leader_call_item (tenant_id, item_id, occurrence_id, person_id, reason, created_at)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'unconfirmed_standing', $5::timestamptz)
         ON CONFLICT (tenant_id, occurrence_id, person_id, reason) DO NOTHING`,
        [tenantId, randomUUID(), occurrence.occurrenceId, ride.participant_id, now],
      );
    } else {
      const legs = (["outbound", "return"] as const).filter((leg) => (leg === "outbound" ? ride.outbound : ride.return_leg) === "required");
      const held = await tx.query(
        `SELECT 1 FROM request_rider_leg WHERE tenant_id = $1::uuid AND occurrence_id = $2::uuid AND active
           AND person_id = $3::uuid AND leg = ANY($4::text[])`,
        [tenantId, occurrence.occurrenceId, ride.participant_id, legs],
      );
      if (held.length > 0) {
        outcomes.push({ standingId: ride.standing_id, outcome: "already_holds_leg", requestId: null });
        continue;
      }
      requestId = await bookRequest(tx, tenantId, occurrence, ride, legs, facts.get(ride.participant_id)?.hasPhone ?? true, now);
      outcome = "booked";
    }
    await tx.query(
      `INSERT INTO standing_booking (tenant_id, standing_id, occurrence_id, outcome, request_id, decided_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::uuid, $6::timestamptz)`,
      [tenantId, ride.standing_id, occurrence.occurrenceId, outcome, requestId, now],
    );
    outcomes.push({ standingId: ride.standing_id, outcome, requestId });
  }
  if (outcomes.some((entry) => entry.outcome === "booked")) {
    await tx.query(
      `UPDATE occurrence SET input_version = input_version + 1
       WHERE tenant_id = $1::uuid AND occurrence_id = $2::uuid AND input_version = $3`,
      [tenantId, occurrence.occurrenceId, occurrence.inputVersion],
    );
  }
  return { family: "committed", outcomes };
}

async function bookRequest(
  tx: Tx,
  tenantId: string,
  occurrence: OccurrenceRecord,
  ride: StandingRow,
  legs: readonly ("outbound" | "return")[],
  hasPhone: boolean,
  now: string,
): Promise<string> {
  const requestId = randomUUID();
  const snapshotId = randomUUID();
  const phase = hasPhone ? "before_ask" : "standing";
  const state = hasPhone ? "awaiting_confirmation" : "confirmed";
  await tx.query(
    `INSERT INTO pickup_snapshot (tenant_id, snapshot_id, person_id, address_line, source, created_at)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 'entered', $5::timestamptz)`,
    [tenantId, snapshotId, ride.participant_id, ride.address_line, now],
  );
  await tx.query(
    `INSERT INTO ride_request
       (tenant_id, request_id, occurrence_id, requested_by, pickup_snapshot_id, confirmation_phase, version,
        occurrence_revision, created_command_id, received_at, created_at)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6, 1, $7, $2::uuid, $8::timestamptz, $8::timestamptz)`,
    [tenantId, requestId, occurrence.occurrenceId, ride.participant_id, snapshotId, phase, occurrence.revision, now],
  );
  await tx.query("INSERT INTO request_person (tenant_id, request_id, person_id) VALUES ($1::uuid, $2::uuid, $3::uuid)", [
    tenantId,
    requestId,
    ride.participant_id,
  ]);
  for (const leg of ["outbound", "return"] as const) {
    const required = legs.includes(leg);
    await tx.query("INSERT INTO request_leg (tenant_id, request_id, leg, intent, state) VALUES ($1::uuid, $2::uuid, $3, $4, $5)", [
      tenantId,
      requestId,
      leg,
      required ? "required" : "declined",
      required ? state : null,
    ]);
    if (required) {
      await tx.query(
        `INSERT INTO request_rider_leg (tenant_id, request_id, person_id, leg, occurrence_id, active)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::uuid, true)`,
        [tenantId, requestId, ride.participant_id, leg, occurrence.occurrenceId],
      );
    }
  }
  return requestId;
}

/**
 * BL-023 G1: a revised Sunday moves standing pickups for participants without phones. The driver is
 * told (the revision intent), the contact is asked to confirm, and the participant is never addressed.
 * Returns the contacts to ask, replacing those participants in the notice list.
 */
export async function flagStandingChanges(tx: Tx, tenantId: string, occurrenceId: string): Promise<Map<string, string>> {
  const participants = await tx.query<{ participant_id: string }>(
    `SELECT DISTINCT s.participant_id::text
     FROM standing_booking b JOIN standing_ride s
       ON s.tenant_id = b.tenant_id AND s.standing_id = b.standing_id
     WHERE b.tenant_id = $1::uuid AND b.occurrence_id = $2::uuid AND b.outcome = 'booked'
     ORDER BY s.participant_id::text`,
    [tenantId, occurrenceId],
  );
  const withoutPhone: string[] = [];
  for (const row of participants) {
    // Availability is independent of text permission. Never retain contact digits in this map.
    const hasPhone = (await usableContact(tx, row.participant_id)) !== null;
    if (!hasPhone) withoutPhone.push(row.participant_id);
  }
  if (withoutPhone.length === 0) return new Map();
  const rows = await tx.query<{ participant_id: string; contact_id: string }>(
    `UPDATE standing_booking b SET change_status = 'awaiting_contact'
     FROM standing_ride s
     WHERE s.tenant_id = b.tenant_id AND s.standing_id = b.standing_id
       AND s.participant_id = ANY($3::uuid[])
       AND b.tenant_id = $1::uuid AND b.occurrence_id = $2::uuid AND b.outcome = 'booked'
     RETURNING s.participant_id::text, s.contact_id::text`,
    [tenantId, occurrenceId, withoutPhone],
  );
  return new Map(rows.map((row) => [row.participant_id, row.contact_id]));
}

/** At the close, a moved standing pickup the contact has not confirmed stays on the plan, flagged, with a chase call. */
export async function flagUnconfirmedStandingChanges(tx: Tx, tenantId: string, occurrenceId: string, now: Date): Promise<string[]> {
  const rows = await tx.query<{ participant_id: string }>(
    `UPDATE standing_booking b SET change_status = 'not_confirmed'
     FROM standing_ride s
     WHERE s.tenant_id = b.tenant_id AND s.standing_id = b.standing_id
       AND b.tenant_id = $1::uuid AND b.occurrence_id = $2::uuid AND b.change_status = 'awaiting_contact'
     RETURNING s.participant_id::text`,
    [tenantId, occurrenceId],
  );
  for (const row of rows) {
    await tx.query(
      `INSERT INTO leader_call_item (tenant_id, item_id, occurrence_id, person_id, reason, created_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'standing_change_unconfirmed', $5::timestamptz)
       ON CONFLICT (tenant_id, occurrence_id, person_id, reason) DO NOTHING`,
      [tenantId, randomUUID(), occurrenceId, row.participant_id, now.toISOString()],
    );
  }
  return rows.map((row) => row.participant_id);
}

const confirmChangePayload = z.object({ standing_id: z.string().uuid(), occurrence_id: z.string().uuid() }).strict();

/** BL-023 G1: the contact (never the participant) confirms the moved Sunday. */
export async function confirmStandingChange(
  tx: Tx,
  authorized: AuthorizedContext,
  envelope: CommandEnvelope,
  clock: Clock,
): Promise<{ family: "committed"; changeStatus: "confirmed" } | { family: "forbidden" } | { family: "idempotency_conflict" } | { family: "already_applied"; commandId: string; committedVersion: number }> {
  type Result = Awaited<ReturnType<typeof confirmStandingChange>>;
  const kind = "confirm_standing_change";
  const payload = parse(confirmChangePayload, envelope.payload);
  const frame = await beginCommand<Result>(tx, authorized, envelope, kind, canonicalDigest, () => clock.now().toISOString());
  if (frame.done) {
    return frame.done;
  }
  const tenantId = authorized.tenantId;
  const row = envelope.tenant_context === tenantId ? await lockStanding(tx, tenantId, payload.standing_id) : null;
  if (!row || row.contact_id !== authorized.actorId) {
    return frame.refuse({ family: "forbidden" });
  }
  const updated = await tx.query(
    `UPDATE standing_booking SET change_status = 'confirmed'
     WHERE tenant_id = $1::uuid AND standing_id = $2::uuid AND occurrence_id = $3::uuid
       AND change_status IN ('awaiting_contact', 'not_confirmed')
     RETURNING 1`,
    [tenantId, payload.standing_id, payload.occurrence_id],
  );
  if (updated.length === 0) {
    return frame.refuse({ family: "forbidden" });
  }
  const result = { family: "committed" as const, changeStatus: "confirmed" as const };
  await storeReceipt(tx, authorized, envelope.command_id, frame.digest, kind, result, 1, clock.now().toISOString());
  return result;
}

export interface StandingView {
  standingId: string;
  participant: string;
  contact: string;
  since: string;
  reviewDue: string;
  lastReview: { confirmedBy: string; recordedBy: string; at: string } | null;
  stopped: boolean;
  leftOut: string[];
  sundays: { localDate: string; words: "standing" | "left out" | "unconfirmed standing" | "stopped" | "changed time not confirmed" | "changed time, awaiting contact" }[];
}

/** The standing-ride record for its contact, the participant, an enrollment coordinator or a chase seat. Others get null. */
export async function readStanding(tx: Tx, authorized: AuthorizedContext, standingId: string): Promise<StandingView | null> {
  const rows = await tx.query<StandingRow & { participant_name: string; contact_name: string }>(
    `SELECT s.standing_id::text, s.series_id::text, s.participant_id::text, s.contact_id::text, s.enrolled_by::text, s.address_line,
            s.outbound, s.return_leg, s.since::text, s.review_due::text, s.version, s.stopped_at,
            pp.display_name AS participant_name, pc.display_name AS contact_name
     FROM standing_ride s
     JOIN person pp ON pp.person_id = s.participant_id
     JOIN person pc ON pc.person_id = s.contact_id
     WHERE s.tenant_id = $1::uuid AND s.standing_id = $2::uuid`,
    [authorized.tenantId, standingId],
  );
  const row = rows[0];
  const staff = authorized.capabilities.includes(CAPABILITY.enrollmentCoordinator) || authorized.capabilities.includes(CAPABILITY.chaseSeat);
  if (!row || (!staff && authorized.actorId !== row.contact_id && authorized.actorId !== row.participant_id)) {
    return null;
  }
  const reviews = await tx.query<{ confirmed_by: string; recorded_by: string; confirmed_at: Date }>(
    `SELECT confirmed_by::text, recorded_by::text, confirmed_at FROM standing_review
     WHERE tenant_id = $1::uuid AND standing_id = $2::uuid ORDER BY confirmed_at DESC LIMIT 1`,
    [authorized.tenantId, standingId],
  );
  const excluded = await tx.query<{ local_date: string }>(
    "SELECT local_date::text FROM standing_exclusion WHERE tenant_id = $1::uuid AND standing_id = $2::uuid ORDER BY local_date",
    [authorized.tenantId, standingId],
  );
  const bookings = await tx.query<{ local_date: string; outcome: string; change_status: string | null }>(
    `SELECT o.local_date::text, b.outcome, b.change_status FROM standing_booking b
     JOIN occurrence o ON o.tenant_id = b.tenant_id AND o.occurrence_id = b.occurrence_id
     WHERE b.tenant_id = $1::uuid AND b.standing_id = $2::uuid ORDER BY o.local_date`,
    [authorized.tenantId, standingId],
  );
  const words = (outcome: string, change: string | null): StandingView["sundays"][number]["words"] => {
    if (change === "not_confirmed") return "changed time not confirmed";
    if (change === "awaiting_contact") return "changed time, awaiting contact";
    if (outcome === "excluded") return "left out";
    if (outcome === "unconfirmed_standing") return "unconfirmed standing";
    if (outcome === "stopped") return "stopped";
    return "standing";
  };
  const review = reviews[0];
  return {
    standingId,
    participant: row.participant_name,
    contact: row.contact_name,
    since: row.since,
    reviewDue: row.review_due,
    lastReview: review ? { confirmedBy: review.confirmed_by, recordedBy: review.recorded_by, at: new Date(review.confirmed_at).toISOString() } : null,
    stopped: row.stopped_at !== null,
    leftOut: excluded.map((entry) => entry.local_date),
    sundays: bookings.map((booking) => ({ localDate: booking.local_date, words: words(booking.outcome, booking.change_status) })),
  };
}

/** Payload checks for routes: each throws DemandPayloadError before any database work (card addition 012). */
export const checkStandingPayload = {
  enroll(value: unknown): void {
    const payload = parse(enrollPayload, value);
    if (payload.participant_id === payload.contact_id) {
      throw new DemandPayloadError(["contact_id: the contact is another person"]);
    }
    if (payload.outbound === "declined" && payload.return === "declined") {
      throw new DemandPayloadError(["legs: at least one leg is required"]);
    }
  },
  contactAction(value: unknown): void {
    const payload = parse(contactPayload, value);
    if (payload.action === "leave_out" && !payload.local_date) {
      throw new DemandPayloadError(["local_date: required to leave out a Sunday"]);
    }
  },
  confirmChange(value: unknown): void {
    parse(confirmChangePayload, value);
  },
};
