/**
 * Saturday answers and the close (BL-021 A3/A5/G3/G4, BL-024 A1-A3/G1-G3) over Postgres.
 *
 * Decided rules applied: `rule.own_answer` (an adult's own answer about their seat wins over
 * another person's; children follow the adult who requested), `rule.request_as_confirmation`
 * (a reply counts by when it is received; an in-window edit confirms), `rule.silence` (silence at
 * the close leaves a rider off), `rule.late_yes_before_cutoff` (a YES after the close and before
 * the re-solve cutoff joins the next re-solve), `rule.leader_recorded_answer` and
 * `rule.undelivered_ask`. Answers are append-only; leg state is recomputed from them.
 *
 * Every command: command key, then occurrence row, then request key (contract 01); trusted receipt
 * time from ingress (contract 03); refusals stored and replayed (decisions.T2-004 item 2); version
 * advances conditional on the version read under lock (decisions.T2-004 item 3).
 */
import { randomUUID } from "node:crypto";
import { advanceInputVersion, clockInstant, localDateKey, lockOccurrence, occurrenceClocks, zonedToUtc, type OccurrenceRecord } from "@seats/calendar";
import type { Tx } from "@seats/db";
import { canonicalDigest, type AuthorizedContext, type Clock, type CommandEnvelope } from "@seats/shared";
import { z } from "zod";
import { CAPABILITY, type MemberFactSource, type MemberFacts } from "./member-facts-placeholder.ts";
import type { RiderAgeFactsSource } from "./person-facts.ts";
import { integratedAgeFacts } from "./people-adapter.ts";
import { appendOutbox, lockCommand, lockKey, priorReceipt, replayed, storeReceipt } from "./receipts.ts";
import { flagUnconfirmedStandingChanges } from "./standing-rides.ts";
import { DemandPayloadError, type ConfirmationPhase, type LegIntent, type LegName, type LegState } from "./results.ts";

import { riderStandings, type AnswerValue, type AnswerRecord, type RiderStanding } from "./answer-rules.ts";
export { effectiveAnswer, riderStandings } from "./answer-rules.ts";
export type { AnswerValue, AnswerRecord, RiderStanding } from "./answer-rules.ts";

export type AnswerSource = "web" | "sms" | "phoned" | "request_edit";
export type ReasonClass = "withdrawn" | "answered_no" | "sunday_cancelled";

export interface LegRecord {
  leg: LegName;
  intent: LegIntent;
  state: LegState | null;
  reasonClass: ReasonClass | null;
  /** Receipt of a later re-requirement; null/absent for the original request. */
  requiredFrom?: Date | null;
}

/**
 * Pure leg rule. Planning-owned states (assigned, unmet) and an explicit withdrawal are left alone.
 * A leg is confirmed when its earliest coming rider became coming before the re-solve cutoff,
 * late_pending after it; with nobody coming it is cancelled (everyone said no), awaiting an
 * answer before the close, or excluded for silence after it.
 */
export function nextLegState(
  leg: LegRecord,
  standings: readonly RiderStanding[],
  now: Date,
  marks: { close: Date; resolveCutoff: Date },
): { state: LegState | null; reasonClass: ReasonClass | null } {
  if (leg.intent === "declined") {
    return { state: null, reasonClass: null };
  }
  if (leg.state === "assigned" || leg.state === "unmet" || (leg.state === "cancelled" && leg.reasonClass !== "answered_no")) {
    return { state: leg.state, reasonClass: leg.reasonClass };
  }
  const since = standings
    .map((standing) => standing.comingSince)
    .filter((value): value is Date => value !== null)
    .sort((a, b) => a.getTime() - b.getTime())[0];
  if (since) {
    return { state: since.getTime() < marks.resolveCutoff.getTime() ? "confirmed" : "late_pending", reasonClass: null };
  }
  // A revision invalidates an old answer, but never restores a released rider without a new YES.
  if (leg.state === "cancelled" && leg.reasonClass === "answered_no") {
    return { state: "cancelled", reasonClass: "answered_no" };
  }
  if (standings.length > 0 && standings.every((standing) => standing.effective === "no")) {
    return { state: "cancelled", reasonClass: "answered_no" };
  }
  return { state: now.getTime() < marks.close.getTime() ? "awaiting_confirmation" : "excluded_no_reply", reasonClass: null };
}

export interface AnswerDependencies {
  facts: MemberFactSource;
}

export const placeholderAnswerDependencies: AnswerDependencies = { facts: integratedAgeFacts };

interface RequestState {
  requestId: string;
  occurrenceId: string;
  requestedBy: string;
  phase: ConfirmationPhase;
  version: number;
  receivedAt: Date;
  riders: string[];
  answers: AnswerRecord[];
  legs: LegRecord[];
}

async function loadRequest(tx: Tx, tenantId: string, requestId: string, lock: boolean): Promise<RequestState | null> {
  const rows = await tx.query<{
    occurrence_id: string;
    requested_by: string;
    confirmation_phase: ConfirmationPhase;
    version: number;
    received_at: Date;
  }>(
    `SELECT occurrence_id::text, requested_by::text, confirmation_phase, version, received_at
     FROM ride_request WHERE tenant_id = $1::uuid AND request_id = $2::uuid${lock ? " FOR UPDATE" : ""}`,
    [tenantId, requestId],
  );
  const row = rows[0];
  if (!row) {
    return null;
  }
  const riders = await tx.query<{ person_id: string }>(
    "SELECT person_id::text FROM request_person WHERE tenant_id = $1::uuid AND request_id = $2::uuid ORDER BY person_id",
    [tenantId, requestId],
  );
  const answers = await tx.query<{ person_id: string; value: AnswerValue; answered_by: string; received_at: Date; recorded_seq: string }>(
    `SELECT person_id::text, value, answered_by::text, received_at, recorded_seq::text
     FROM request_answer WHERE tenant_id = $1::uuid AND request_id = $2::uuid`,
    [tenantId, requestId],
  );
  const legs = await tx.query<{ leg: LegName; intent: LegIntent; state: LegState | null; reason_class: ReasonClass | null; required_from: Date | null }>(
    `SELECT leg, intent, state, reason_class, required_from FROM request_leg
     WHERE tenant_id = $1::uuid AND request_id = $2::uuid ORDER BY CASE leg WHEN 'outbound' THEN 0 ELSE 1 END`,
    [tenantId, requestId],
  );
  return {
    requestId,
    occurrenceId: row.occurrence_id,
    requestedBy: row.requested_by,
    phase: row.confirmation_phase,
    version: row.version,
    receivedAt: new Date(row.received_at),
    riders: riders.map((rider) => rider.person_id),
    answers: answers.map((answer) => ({
      personId: answer.person_id,
      value: answer.value,
      answeredBy: answer.answered_by,
      receivedAt: new Date(answer.received_at),
      seq: Number(answer.recorded_seq),
    })),
    legs: legs.map((leg) => ({ leg: leg.leg, intent: leg.intent, state: leg.state, reasonClass: leg.reason_class,
      requiredFrom: leg.required_from ? new Date(leg.required_from) : null })),
  };
}

/** Lock order everywhere: occurrence row, then the request key and row. */
async function lockRequestScope(
  tx: Tx,
  tenantId: string,
  requestId: string,
): Promise<{ occurrence: OccurrenceRecord; request: RequestState } | null> {
  const located = await tx.query<{ occurrence_id: string }>(
    "SELECT occurrence_id::text FROM ride_request WHERE tenant_id = $1::uuid AND request_id = $2::uuid",
    [tenantId, requestId],
  );
  const occurrenceId = located[0]?.occurrence_id;
  if (!occurrenceId) {
    return null;
  }
  const occurrence = await lockOccurrence(tx, tenantId, occurrenceId);
  if (!occurrence) {
    return null;
  }
  await lockKey(tx, `demand:request:${tenantId}:${requestId}`);
  const request = await loadRequest(tx, tenantId, requestId, true);
  return request ? { occurrence, request } : null;
}

/** Re-reads answers and legs after this command's own writes; the rows are already locked. */
async function reload(tx: Tx, tenantId: string, request: RequestState): Promise<RequestState> {
  const fresh = await loadRequest(tx, tenantId, request.requestId, false);
  if (!fresh) {
    throw new Error("locked request disappeared");
  }
  return fresh;
}

function marksFor(occurrence: OccurrenceRecord, now: Date): { close: Date; resolveCutoff: Date } {
  const clocks = occurrenceClocks(occurrence, now);
  return { close: clockInstant(clocks, "ordinary_close"), resolveCutoff: clockInstant(clocks, "resolve_cutoff") };
}

/** Recomputes and stores leg states. */
async function recompute(
  tx: Tx,
  tenantId: string,
  request: RequestState,
  facts: ReadonlyMap<string, Pick<MemberFacts, "isChild">>,
  occurrence: OccurrenceRecord,
  now: Date,
): Promise<{ legs: LegRecord[]; changed: boolean }> {
  const standings = riderStandings({
    riders: request.riders,
    facts,
    requesterId: request.requestedBy,
    answers: request.answers,
    phase: request.phase,
    receivedAt: request.receivedAt,
    freshFrom: occurrence.freshAnswersFrom,
  });
  const marks = marksFor(occurrence, now);
  const clocks = occurrenceClocks(occurrence, now);
  const ask = clockInstant(clocks, "rider_ask");
  const meetingStart = Date.parse(zonedToUtc({ ...occurrence.localDate, ...occurrence.start }, occurrence.timeZone));
  let changed = false;
  const legs: LegRecord[] = [];
  for (const leg of request.legs) {
    const requiredFrom = leg.requiredFrom;
    // A prior outbound YES cannot backdate a return that was only re-required after the cutoff.
    const legStandings = requiredFrom ? riderStandings({
      riders: request.riders, facts, requesterId: request.requestedBy, answers: request.answers,
      phase: requiredFrom.getTime() < ask.getTime() ? "before_ask" : "in_window",
      receivedAt: requiredFrom, freshFrom: occurrence.freshAnswersFrom,
    }).map((standing) => ({ ...standing,
      comingSince: standing.comingSince ? new Date(Math.max(standing.comingSince.getTime(), requiredFrom.getTime())) : null,
    })) : standings;
    let next = nextLegState(leg, legStandings, now, marks);
    const lateRequired = requiredFrom && requiredFrom.getTime() >= marks.resolveCutoff.getTime();
    if (lateRequired && leg.intent === "required" && next.state === "late_pending" && now.getTime() >= meetingStart) {
      next = { state: "unmet", reasonClass: null };
      for (const personId of request.riders) {
        await tx.query(
          `INSERT INTO leader_call_item (tenant_id, item_id, occurrence_id, person_id, reason, created_at)
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'late_leg_required', $5::timestamptz)
           ON CONFLICT (tenant_id, occurrence_id, person_id, reason)
           DO UPDATE SET resolved_at = NULL, resolved_by = NULL`,
          [tenantId, randomUUID(), occurrence.occurrenceId, personId, now.toISOString()],
        );
      }
      await appendOutbox(tx, tenantId, randomUUID(), randomUUID(), "demand.late_leg_handoff", {
        request_id: request.requestId, occurrence_id: occurrence.occurrenceId, leg: leg.leg,
        received_at: requiredFrom.toISOString(), route: "leaders_only",
        logical_key: `late-leg:${request.requestId}:${leg.leg}:${requiredFrom.toISOString()}:leaders`,
      }, now.toISOString());
    }
    if (next.state !== leg.state || next.reasonClass !== leg.reasonClass) {
      changed = true;
      await tx.query(
        `UPDATE request_leg SET state = $4, reason_class = $5
         WHERE tenant_id = $1::uuid AND request_id = $2::uuid AND leg = $3`,
        [tenantId, request.requestId, leg.leg, next.state, next.reasonClass],
      );
    }
    legs.push({ ...leg, ...next });
  }
  return { legs, changed };
}

async function insertAnswer(
  tx: Tx,
  tenantId: string,
  input: {
    requestId: string;
    personId: string;
    value: AnswerValue;
    answeredBy: string;
    recordedBy: string;
    source: AnswerSource;
    receivedAt: Date;
    commandId: string;
  },
): Promise<void> {
  await tx.query(
    `INSERT INTO request_answer
       (tenant_id, answer_id, request_id, person_id, value, answered_by, recorded_by, source, received_at, command_id)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6::uuid, $7::uuid, $8, $9::timestamptz, $10::uuid)`,
    [
      tenantId,
      randomUUID(),
      input.requestId,
      input.personId,
      input.value,
      input.answeredBy,
      input.recordedBy,
      input.source,
      input.receivedAt.toISOString(),
      input.commandId,
    ],
  );
}

/** Conditional request version advance (decisions.T2-004 item 3). */
async function advanceRequestVersion(tx: Tx, tenantId: string, request: RequestState): Promise<number> {
  const rows = await tx.query<{ version: number }>(
    `UPDATE ride_request SET version = version + 1
     WHERE tenant_id = $1::uuid AND request_id = $2::uuid AND version = $3
     RETURNING version`,
    [tenantId, request.requestId, request.version],
  );
  const next = rows[0]?.version;
  if (next === undefined) {
    throw new Error("request version moved under its row lock");
  }
  return next;
}

/** Confirmed demand changed: advance the occurrence input_version once (contract 01). */
async function advanceOccurrence(tx: Tx, tenantId: string, occurrence: OccurrenceRecord): Promise<void> {
  if ((await advanceInputVersion(tx, tenantId, occurrence)) === null) {
    throw new Error("occurrence input_version moved under its row lock");
  }
}

export type AnswerRefusal =
  | { family: "version_conflict"; currentVersion: number }
  | { family: "forbidden" }
  | { family: "missing_fact"; fact: "member_facts" }
  | { family: "known_policy_denial"; reason: "rider_already_on_request"; personIds: string[] }
  | { family: "known_policy_denial"; reason: "leg_already_assigned" }
  /** A new cancel command for a request with nothing left to cancel. A resend of the first cancel is `already_applied`. */
  | { family: "known_policy_denial"; reason: "request_already_cancelled" | "confirmation_not_needed" }
  | { family: "cutoff_closed"; reason: "occurrence_cancelled" | "no_meeting" };

/** The Sunday will not happen: a typed refusal the rider may see (BL-026 A2), not a neutral forbidden. */
function notScheduled(occurrence: OccurrenceRecord): AnswerRefusal | null {
  if (occurrence.status === "cancelled") {
    return { family: "cutoff_closed", reason: "occurrence_cancelled" };
  }
  if (occurrence.status === "no_meeting") {
    return { family: "cutoff_closed", reason: "no_meeting" };
  }
  return null;
}

export type AnswerResult =
  | {
      family: "committed";
      commandId: string;
      requestId: string;
      committedVersion: number;
      legs: LegRecord[];
      readback: boolean;
      /** A phoned occurrence-wide answer may update several disjoint-leg requests. */
      requests?: { requestId: string; committedVersion: number; legs: LegRecord[] }[];
    }
  | { family: "already_applied"; commandId: string; requestId: string; committedVersion: number }
  | { family: "idempotency_conflict" }
  | AnswerRefusal;

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new DemandPayloadError(parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`));
  }
  return parsed.data;
}

interface CommandFrame {
  digest: string;
  done: AnswerResult | null;
  refuse: (result: AnswerRefusal) => Promise<AnswerResult>;
}

/** Command key lock, receipt replay, and a refusal writer for the rest of the command. */
async function begin(tx: Tx, authorized: AuthorizedContext, envelope: CommandEnvelope, kind: string, clock: Clock): Promise<CommandFrame> {
  const digest = canonicalDigest({ kind, payload: envelope.payload });
  await lockCommand(tx, authorized, envelope.command_id);
  const prior = await priorReceipt(tx, authorized, envelope.command_id, digest, kind);
  const refuse = async (result: AnswerRefusal): Promise<AnswerResult> => {
    await storeReceipt(tx, authorized, envelope.command_id, digest, kind, result, 0, clock.now().toISOString());
    return result;
  };
  if (prior.kind === "conflict") {
    return { digest, done: { family: "idempotency_conflict" }, refuse };
  }
  if (prior.kind === "same") {
    return { digest, done: replayed(prior, envelope.command_id) as AnswerResult, refuse };
  }
  return { digest, done: null, refuse };
}

const answerSeatsPayload = z
  .object({
    request_id: z.string().uuid(),
    answers: z.array(z.object({ person_id: z.string().uuid(), value: z.enum(["yes", "no"]) }).strict()).min(1),
    source: z.enum(["web", "sms"]),
  })
  .strict();

/**
 * A requester or named rider answers "still coming?" for one or more seats. An adult answers for
 * themselves; the requester may answer for the named party. `receivedAt` is the trusted receipt
 * time (the API ingress clock for web, the provider receipt for SMS), never a client claim.
 */
export async function answerSeats(
  tx: Tx,
  authorized: AuthorizedContext,
  envelope: CommandEnvelope,
  clock: Clock,
  receivedAt: Date,
  deps: { facts: RiderAgeFactsSource; confirmOwnRequest?: boolean } = placeholderAnswerDependencies,
): Promise<AnswerResult> {
  const kind = "answer_seats";
  const payload = parse(answerSeatsPayload, envelope.payload);
  if (new Set(payload.answers.map((answer) => answer.person_id)).size !== payload.answers.length) {
    throw new DemandPayloadError(["answers: each person is answered once per command"]);
  }
  const frame = await begin(tx, authorized, envelope, kind, clock);
  if (frame.done) {
    return frame.done;
  }
  const tenantId = authorized.tenantId;
  if (envelope.tenant_context !== tenantId || !authorized.capabilities.includes(CAPABILITY.member)) {
    return frame.refuse({ family: "forbidden" });
  }
  const scope = await lockRequestScope(tx, tenantId, payload.request_id);
  if (!scope) {
    return frame.refuse({ family: "forbidden" });
  }
  const { occurrence, request } = scope;
  const actor = authorized.actorId;
  const isRequester = request.requestedBy === actor;
  if (deps.confirmOwnRequest) {
    if (!isRequester || !request.riders.includes(actor)) return frame.refuse({ family: "forbidden" });
    if (request.version !== envelope.expected_version) return frame.refuse({ family: "version_conflict", currentVersion: request.version });
    if (!request.legs.some(leg => leg.intent === "required" && leg.state === "awaiting_confirmation"))
      return frame.refuse({ family: "known_policy_denial", reason: "confirmation_not_needed" });
  }
  if (!isRequester && !request.riders.includes(actor)) {
    return frame.refuse({ family: "forbidden" });
  }
  for (const answer of payload.answers) {
    const ownSeat = answer.person_id === actor;
    if (!request.riders.includes(answer.person_id) || (!ownSeat && !isRequester)) {
      return frame.refuse({ family: "forbidden" });
    }
  }
  const facts = await deps.facts.read(tx, tenantId, request.riders, localDateKey(occurrence.localDate));
  if (request.riders.some((personId) => !facts.has(personId))) {
    return frame.refuse({ family: "missing_fact", fact: "member_facts" });
  }
  // A child who is not the requester follows the adult who requested; their own reply is not an answer.
  if (!isRequester && facts.get(actor)?.isChild) {
    return frame.refuse({ family: "forbidden" });
  }
  const closed = notScheduled(occurrence);
  if (closed) {
    return frame.refuse(closed);
  }
  for (const answer of payload.answers) {
    await insertAnswer(tx, tenantId, {
      requestId: request.requestId,
      personId: answer.person_id,
      value: answer.value,
      answeredBy: actor,
      recordedBy: actor,
      source: payload.source,
      receivedAt,
      commandId: envelope.command_id,
    });
  }
  const now = clock.now();
  const recomputed = await recompute(tx, tenantId, await reload(tx, tenantId, request), facts, occurrence, now);
  const committedVersion = await advanceRequestVersion(tx, tenantId, request);
  await advanceOccurrence(tx, tenantId, occurrence);
  const createdAt = now.toISOString();
  await appendOutbox(tx, tenantId, randomUUID(), envelope.command_id, "demand.answer_recorded", {
    request_id: request.requestId,
    occurrence_id: request.occurrenceId,
    answers: payload.answers,
    source: payload.source,
    received_at: receivedAt.toISOString(),
    legs: recomputed.legs,
  }, createdAt);
  const result: AnswerResult = {
    family: "committed",
    commandId: envelope.command_id,
    requestId: request.requestId,
    committedVersion,
    legs: recomputed.legs,
    readback: false,
  };
  await storeReceipt(tx, authorized, envelope.command_id, frame.digest, kind, result, committedVersion, createdAt);
  return result;
}

const phonedPayload = z
  .object({
    occurrence_id: z.string().uuid(),
    person_id: z.string().uuid(),
    value: z.enum(["yes", "no"]),
  })
  .strict();

/**
 * `rule.leader_recorded_answer` for a rider: a chase seat records a phoned answer under their
 * own name. It is the rider's own answer (their later answer still overrides it by receipt time),
 * never for an assisted rider, and a read-back is queued only if the rider consented to texts.
 * `receivedAt` is when the chase seat's entry reached the API.
 */
export async function recordPhonedAnswer(
  tx: Tx,
  authorized: AuthorizedContext,
  envelope: CommandEnvelope,
  clock: Clock,
  receivedAt: Date,
  deps: AnswerDependencies = placeholderAnswerDependencies,
): Promise<AnswerResult> {
  const kind = "phoned_answer";
  const payload = parse(phonedPayload, envelope.payload);
  const frame = await begin(tx, authorized, envelope, kind, clock);
  if (frame.done) {
    return frame.done;
  }
  const tenantId = authorized.tenantId;
  if (
    envelope.tenant_context !== tenantId ||
    !authorized.capabilities.includes(CAPABILITY.chaseSeat) ||
    payload.person_id === authorized.actorId
  ) {
    return frame.refuse({ family: "forbidden" });
  }
  const occurrence = await lockOccurrence(tx, tenantId, payload.occurrence_id);
  if (!occurrence) {
    return frame.refuse({ family: "forbidden" });
  }
  const closed = notScheduled(occurrence);
  if (closed) {
    return frame.refuse(closed);
  }
  const requestRows = await tx.query<{ request_id: string }>(
    `SELECT r.request_id::text FROM ride_request r
     JOIN request_person rp ON rp.tenant_id = r.tenant_id AND rp.request_id = r.request_id
     WHERE r.tenant_id = $1::uuid AND r.occurrence_id = $2::uuid AND rp.person_id = $3::uuid
     ORDER BY r.request_id`,
    [tenantId, payload.occurrence_id, payload.person_id],
  );
  if (requestRows.length === 0) {
    return frame.refuse({ family: "forbidden" });
  }
  const requests: RequestState[] = [];
  for (const { request_id: requestId } of requestRows) {
    await lockKey(tx, `demand:request:${tenantId}:${requestId}`);
    const request = await loadRequest(tx, tenantId, requestId, true);
    if (!request) {
      throw new Error("request disappeared under occurrence lock");
    }
    requests.push(request);
  }
  const riderIds = [...new Set(requests.flatMap((request) => request.riders))];
  const facts = await deps.facts.read(tx, tenantId, riderIds, localDateKey(occurrence.localDate));
  const subject = facts.get(payload.person_id);
  if (!subject || riderIds.some((personId) => !facts.has(personId))) {
    return frame.refuse({ family: "missing_fact", fact: "member_facts" });
  }
  if (subject.assisted) {
    return frame.refuse({ family: "forbidden" });
  }
  const now = clock.now();
  const createdAt = now.toISOString();
  const updated: { requestId: string; committedVersion: number; legs: LegRecord[] }[] = [];
  for (const request of requests) {
    await insertAnswer(tx, tenantId, {
      requestId: request.requestId,
      personId: payload.person_id,
      value: payload.value,
      answeredBy: payload.person_id,
      recordedBy: authorized.actorId,
      source: "phoned",
      receivedAt,
      commandId: envelope.command_id,
    });
    const recomputed = await recompute(tx, tenantId, await reload(tx, tenantId, request), facts, occurrence, now);
    const committedVersion = await advanceRequestVersion(tx, tenantId, request);
    updated.push({ requestId: request.requestId, committedVersion, legs: recomputed.legs });
    await appendOutbox(tx, tenantId, randomUUID(), envelope.command_id, "demand.answer_recorded", {
      request_id: request.requestId,
      occurrence_id: payload.occurrence_id,
      answers: [{ person_id: payload.person_id, value: payload.value }],
      source: "phoned",
      received_at: receivedAt.toISOString(),
      legs: recomputed.legs,
    }, createdAt);
  }
  await advanceOccurrence(tx, tenantId, occurrence);
  const first = updated[0];
  if (!first) {
    throw new Error("phoned answer has no request");
  }
  const readback = subject.textConsent;
  if (readback) {
    await appendOutbox(tx, tenantId, randomUUID(), envelope.command_id, "demand.answer_readback", {
      request_id: first.requestId,
      request_ids: updated.map((request) => request.requestId),
      occurrence_id: payload.occurrence_id,
      person_id: payload.person_id,
      value: payload.value,
    }, createdAt);
  }
  const result: AnswerResult = { family: "committed", commandId: envelope.command_id, ...first, readback, requests: updated };
  await storeReceipt(tx, authorized, envelope.command_id, frame.digest, kind, result, first.committedVersion, createdAt);
  return result;
}

const editLegsPayload = z
  .object({
    request_id: z.string().uuid(),
    outbound: z.enum(["required", "declined", "withdrawn"]),
    return: z.enum(["required", "declined", "withdrawn"]),
  })
  .strict();

/**
 * The requester edits which legs this Sunday's request needs (BL-021 A3 wait-or-withdraw, BL-024 G1).
 * An edit received inside the Saturday window (from the ask to the close) also confirms the named
 * party. Withdrawing a leg cancels it with reason class "withdrawn"; a newly declined leg has no
 * state. Either releases that leg's rider claims; re-requiring a leg reclaims it (RV0139 F1).
 */
export async function editRequestLegs(
  tx: Tx,
  authorized: AuthorizedContext,
  envelope: CommandEnvelope,
  clock: Clock,
  receivedAt: Date,
  deps: AnswerDependencies = placeholderAnswerDependencies,
): Promise<AnswerResult> {
  const kind = "edit_legs";
  const payload = parse(editLegsPayload, envelope.payload);
  if (payload.outbound !== "required" && payload.return !== "required") {
    throw new DemandPayloadError(["legs: an edit keeps at least one required leg; cancel the request instead"]);
  }
  const frame = await begin(tx, authorized, envelope, kind, clock);
  if (frame.done) {
    return frame.done;
  }
  const tenantId = authorized.tenantId;
  if (envelope.tenant_context !== tenantId || !authorized.capabilities.includes(CAPABILITY.member)) {
    return frame.refuse({ family: "forbidden" });
  }
  const scope = await lockRequestScope(tx, tenantId, payload.request_id);
  if (!scope || scope.request.requestedBy !== authorized.actorId) {
    return frame.refuse({ family: "forbidden" });
  }
  const { occurrence, request } = scope;
  if (envelope.expected_version !== request.version) {
    return frame.refuse({ family: "version_conflict", currentVersion: request.version });
  }
  const facts = await deps.facts.read(tx, tenantId, request.riders, localDateKey(occurrence.localDate));
  if (request.riders.some((personId) => !facts.has(personId))) {
    return frame.refuse({ family: "missing_fact", fact: "member_facts" });
  }
  const closed = notScheduled(occurrence);
  if (closed) {
    return frame.refuse(closed);
  }
  const reclaim = request.legs.filter(
    (leg) => payload[leg.leg] === "required" && (leg.intent === "declined" || leg.reasonClass === "withdrawn"),
  );
  if (reclaim.length > 0) {
    const held = await tx.query<{ person_id: string }>(
      `SELECT DISTINCT person_id::text FROM request_rider_leg
       WHERE tenant_id = $1::uuid AND occurrence_id = $2::uuid AND active AND request_id <> $3::uuid
         AND person_id = ANY($4::uuid[]) AND leg = ANY($5::text[])
       ORDER BY 1`,
      [tenantId, occurrence.occurrenceId, request.requestId, request.riders, reclaim.map((leg) => leg.leg)],
    );
    if (held.length > 0) {
      return frame.refuse({ family: "known_policy_denial", reason: "rider_already_on_request", personIds: held.map((row) => row.person_id) });
    }
  }
  const now = clock.now();
  const clocks = occurrenceClocks(occurrence, receivedAt);
  const askAt = clockInstant(clocks, "rider_ask");
  const closeAt = clockInstant(clocks, "ordinary_close");
  const createdAt = now.toISOString();
  const withdrawn: LegName[] = [];
  for (const leg of request.legs) {
    const wanted = payload[leg.leg];
    let next: LegRecord | null = null;
    if (wanted === "declined" && leg.intent !== "declined") {
      next = { ...leg, intent: "declined", state: null, reasonClass: null };
    } else if (wanted === "withdrawn" && leg.intent === "required" && leg.state !== "cancelled") {
      next = { ...leg, state: "cancelled", reasonClass: "withdrawn" };
      withdrawn.push(leg.leg);
    } else if (wanted === "required" && (leg.intent === "declined" || leg.reasonClass === "withdrawn")) {
      next = { ...leg, intent: "required", state: "awaiting_confirmation", reasonClass: null, requiredFrom: receivedAt };
    }
    if (!next) {
      continue;
    }
    await tx.query(
      `UPDATE request_leg SET intent = $4, state = $5, reason_class = $6, required_from = $7::timestamptz
       WHERE tenant_id = $1::uuid AND request_id = $2::uuid AND leg = $3`,
      [tenantId, request.requestId, leg.leg, next.intent, next.state, next.reasonClass, next.requiredFrom?.toISOString() ?? null],
    );
    const claimActive = next.intent === "required" && next.state !== "cancelled";
    await tx.query(
      `INSERT INTO request_rider_leg (tenant_id, request_id, person_id, leg, occurrence_id, active)
       SELECT $1::uuid, $2::uuid, rp.person_id, $3, $4::uuid, $5
       FROM request_person rp WHERE rp.tenant_id = $1::uuid AND rp.request_id = $2::uuid
       ON CONFLICT (tenant_id, request_id, person_id, leg) DO UPDATE SET active = EXCLUDED.active`,
      [tenantId, request.requestId, leg.leg, occurrence.occurrenceId, claimActive],
    );
  }
  for (const leg of reclaim) {
    if (receivedAt.getTime() >= clockInstant(clocks, "resolve_cutoff").getTime()) {
      await appendOutbox(tx, tenantId, randomUUID(), envelope.command_id, "demand.leg_required", {
        request_id: request.requestId, occurrence_id: occurrence.occurrenceId, leg: leg.leg,
        received_at: receivedAt.toISOString(),
        route: now.getTime() >= Date.parse(zonedToUtc({ ...occurrence.localDate, ...occurrence.start }, occurrence.timeZone)) ? "leaders_only" : "late",
        logical_key: `late-leg:${request.requestId}:${leg.leg}:${receivedAt.toISOString()}`,
      }, createdAt);
    }
  }
  if (receivedAt.getTime() >= askAt.getTime() && receivedAt.getTime() < closeAt.getTime()) {
    // `rule.request_as_confirmation`: an in-window edit confirms the named party.
    for (const personId of request.riders) {
      await insertAnswer(tx, tenantId, {
        requestId: request.requestId,
        personId,
        value: "yes",
        answeredBy: authorized.actorId,
        recordedBy: authorized.actorId,
        source: "request_edit",
        receivedAt,
        commandId: envelope.command_id,
      });
    }
  }
  const recomputed = await recompute(tx, tenantId, await reload(tx, tenantId, request), facts, occurrence, now);
  const committedVersion = await advanceRequestVersion(tx, tenantId, request);
  await advanceOccurrence(tx, tenantId, occurrence);
  for (const leg of withdrawn) {
    await appendOutbox(tx, tenantId, randomUUID(), envelope.command_id, "demand.leg_withdrawn", {
      request_id: request.requestId,
      occurrence_id: request.occurrenceId,
      leg,
    }, createdAt);
  }
  const result: AnswerResult = {
    family: "committed",
    commandId: envelope.command_id,
    requestId: request.requestId,
    committedVersion,
    legs: recomputed.legs,
    readback: false,
  };
  await storeReceipt(tx, authorized, envelope.command_id, frame.digest, kind, result, committedVersion, createdAt);
  return result;
}

const cancelRequestPayload = z.object({ request_id: z.string().uuid() }).strict();

/**
 * The requester cancels the whole request before a plan has assigned it (BL-021 A2/A3: withdraw).
 * Every still-required leg becomes cancelled with reason class "withdrawn" and its rider claims are
 * released, so the riders may be named on another request. A request with an assigned leg is not
 * cancelled here: after publication a change goes through the late path, which tells the driver.
 * A new cancel command for an already cancelled request is refused as `request_already_cancelled` and writes nothing to the request.
 */
export async function cancelRideRequest(
  tx: Tx,
  authorized: AuthorizedContext,
  envelope: CommandEnvelope,
  clock: Clock,
): Promise<AnswerResult> {
  const kind = "cancel_request";
  const payload = parse(cancelRequestPayload, envelope.payload);
  const frame = await begin(tx, authorized, envelope, kind, clock);
  if (frame.done) {
    return frame.done;
  }
  const tenantId = authorized.tenantId;
  if (envelope.tenant_context !== tenantId || !authorized.capabilities.includes(CAPABILITY.member)) {
    return frame.refuse({ family: "forbidden" });
  }
  const scope = await lockRequestScope(tx, tenantId, payload.request_id);
  if (!scope || scope.request.requestedBy !== authorized.actorId) {
    return frame.refuse({ family: "forbidden" });
  }
  const { occurrence, request } = scope;
  if (envelope.expected_version !== request.version) {
    return frame.refuse({ family: "version_conflict", currentVersion: request.version });
  }
  if (request.legs.some((leg) => leg.state === "assigned")) {
    return frame.refuse({ family: "known_policy_denial", reason: "leg_already_assigned" });
  }
  const open = request.legs.filter((leg) => leg.intent === "required" && leg.state !== "cancelled");
  if (open.length === 0) {
    return frame.refuse({ family: "known_policy_denial", reason: "request_already_cancelled" });
  }
  const createdAt = clock.now().toISOString();
  let committedVersion = request.version;
  {
    for (const leg of open) {
      await tx.query(
        `UPDATE request_leg SET state = 'cancelled', reason_class = 'withdrawn'
         WHERE tenant_id = $1::uuid AND request_id = $2::uuid AND leg = $3`,
        [tenantId, request.requestId, leg.leg],
      );
      await tx.query(
        `UPDATE request_rider_leg SET active = false
         WHERE tenant_id = $1::uuid AND request_id = $2::uuid AND leg = $3 AND active`,
        [tenantId, request.requestId, leg.leg],
      );
    }
    committedVersion = await advanceRequestVersion(tx, tenantId, request);
    await advanceOccurrence(tx, tenantId, occurrence);
    for (const leg of open) {
      await appendOutbox(tx, tenantId, randomUUID(), envelope.command_id, "demand.leg_withdrawn", {
        request_id: request.requestId,
        occurrence_id: request.occurrenceId,
        leg: leg.leg,
      }, createdAt);
    }
  }
  const result: AnswerResult = {
    family: "committed",
    commandId: envelope.command_id,
    requestId: request.requestId,
    committedVersion,
    legs: (await reload(tx, tenantId, request)).legs,
    readback: false,
  };
  await storeReceipt(tx, authorized, envelope.command_id, frame.digest, kind, result, committedVersion, createdAt);
  return result;
}

const undeliveredPayload = z.object({ occurrence_id: z.string().uuid(), person_id: z.string().uuid() }).strict();

/** `rule.undelivered_ask`: a definite delivery failure opens one call item; the close never moves. */
export async function recordAskUndelivered(
  tx: Tx,
  authorized: AuthorizedContext,
  envelope: CommandEnvelope,
  clock: Clock,
): Promise<{ family: "committed"; itemId: string; created: boolean } | { family: "forbidden" }> {
  if (envelope.tenant_context !== authorized.tenantId || !authorized.capabilities.includes(CAPABILITY.messagingWorker)) {
    return { family: "forbidden" };
  }
  const payload = parse(undeliveredPayload, envelope.payload);
  const tenantId = authorized.tenantId;
  const occurrence = await lockOccurrence(tx, tenantId, payload.occurrence_id);
  if (!occurrence) {
    return { family: "forbidden" };
  }
  const inserted = await tx.query<{ item_id: string }>(
    `INSERT INTO leader_call_item (tenant_id, item_id, occurrence_id, person_id, reason, created_at)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'ask_undelivered', $5::timestamptz)
     ON CONFLICT (tenant_id, occurrence_id, person_id, reason) DO NOTHING
     RETURNING item_id::text`,
    [tenantId, randomUUID(), payload.occurrence_id, payload.person_id, clock.now().toISOString()],
  );
  if (inserted[0]) {
    return { family: "committed", itemId: inserted[0].item_id, created: true };
  }
  const existing = await tx.query<{ item_id: string }>(
    `SELECT item_id::text FROM leader_call_item
     WHERE tenant_id = $1::uuid AND occurrence_id = $2::uuid AND person_id = $3::uuid AND reason = 'ask_undelivered'`,
    [tenantId, payload.occurrence_id, payload.person_id],
  );
  return { family: "committed", itemId: existing[0]?.item_id ?? "", created: false };
}

/**
 * The weekly close for one Sunday (`rule.silence`): every open request is recomputed at the close,
 * so a silent rider is excluded and nobody's answer is lost. Idempotent; run by the worker on the
 * database clock after its locks, as a publication-side step.
 */
export async function applyClose(
  tx: Tx,
  authorized: AuthorizedContext,
  occurrenceId: string,
  clock: Clock,
  deps: AnswerDependencies = placeholderAnswerDependencies,
): Promise<{ family: "committed"; changedRequests: string[] } | { family: "forbidden" } | { family: "missing_fact"; fact: "member_facts" }> {
  if (!authorized.capabilities.includes(CAPABILITY.weeklyClose)) {
    return { family: "forbidden" };
  }
  const tenantId = authorized.tenantId;
  const occurrence = await lockOccurrence(tx, tenantId, occurrenceId);
  if (!occurrence) {
    return { family: "forbidden" };
  }
  const now = clock.now();
  const recomputed = await recomputeSunday(tx, tenantId, occurrence, now, deps);
  if ("missing" in recomputed) {
    return { family: "missing_fact", fact: "member_facts" };
  }
  // BL-023 G1: a moved standing pickup the contact has not confirmed by the close stays, flagged, with a chase call.
  const closeAt = marksFor(occurrence, now).close;
  if (now.getTime() >= closeAt.getTime()) {
    await flagUnconfirmedStandingChanges(tx, tenantId, occurrence.occurrenceId, now);
  }
  if (recomputed.changedRequests.length > 0) {
    await advanceOccurrence(tx, tenantId, occurrence);
  }
  return { family: "committed", changedRequests: recomputed.changedRequests };
}

/**
 * Recomputes every request on a locked Sunday at `now`, advancing each changed request's version.
 * The caller holds the occurrence lock and decides whether to advance the occurrence input_version.
 */
export async function recomputeSunday(
  tx: Tx,
  tenantId: string,
  occurrence: OccurrenceRecord,
  now: Date,
  deps: AnswerDependencies = placeholderAnswerDependencies,
  options: { relevantOnly?: boolean } = {},
): Promise<{ changedRequests: string[] } | { missing: true }> {
  const ids = await tx.query<{ request_id: string }>(
    `SELECT r.request_id::text FROM ride_request r WHERE r.tenant_id = $1::uuid AND r.occurrence_id = $2::uuid
     ${options.relevantOnly ? "AND EXISTS (SELECT 1 FROM request_leg l WHERE l.tenant_id = r.tenant_id AND l.request_id = r.request_id AND l.intent = 'required' AND l.state <> 'cancelled')" : ""}
     ORDER BY r.request_id`,
    [tenantId, occurrence.occurrenceId],
  );
  // Acquire every selected request in the existing order before evaluating or writing effects.
  const selected: RequestState[] = [];
  for (const { request_id: requestId } of ids) {
    await lockKey(tx, `demand:request:${tenantId}:${requestId}`);
    const request = await loadRequest(tx, tenantId, requestId, true);
    if (request) selected.push(request);
  }
  const prepared: { request: RequestState; facts: ReadonlyMap<string, MemberFacts> }[] = [];
  for (const request of selected) {
    const facts = await deps.facts.read(tx, tenantId, request.riders, localDateKey(occurrence.localDate));
    if (request.riders.some((personId) => !facts.has(personId))) {
      // A normal typed refusal may be committed by the caller. Keep it completely write-free.
      return { missing: true };
    }
    prepared.push({ request, facts });
  }
  const changedRequests: string[] = [];
  for (const { request, facts } of prepared) {
    const recomputed = await recompute(tx, tenantId, request, facts, occurrence, now);
    if (recomputed.changed) {
      await advanceRequestVersion(tx, tenantId, request);
      changedRequests.push(request.requestId);
    }
  }
  return { changedRequests };
}

/** Payload checks for routes: each throws DemandPayloadError before any database work (card addition 012). */
export const checkPayload = {
  answerSeats(value: unknown): void {
    const payload = parse(answerSeatsPayload, value);
    if (new Set(payload.answers.map((answer) => answer.person_id)).size !== payload.answers.length) {
      throw new DemandPayloadError(["answers: each person is answered once per command"]);
    }
  },
  phonedAnswer(value: unknown): void {
    parse(phonedPayload, value);
  },
  editLegs(value: unknown): void {
    const payload = parse(editLegsPayload, value);
    if (payload.outbound !== "required" && payload.return !== "required") {
      throw new DemandPayloadError(["legs: an edit keeps at least one required leg; cancel the request instead"]);
    }
  },
};
