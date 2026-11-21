/**
 * Requester/rider projection of one request (BL-021 A2/G2/G3). The words come from the
 * decided `term.rider_words` mapping. Anyone who is neither the requester nor a named
 * rider gets null, the same neutral outcome as a missing or other-ward request: no
 * address, no roster, no hint that the request exists.
 */
import { clockInstant, localDateKey, occurrenceClocks, readOccurrence } from "@seats/calendar";
import type { Tx } from "@seats/db";
import type { AuthorizedContext } from "@seats/shared";
import { pendingPickupChange } from "./address.ts";
import { effectiveAnswer, type AnswerValue } from "./answers.ts";
import type { RiderAgeFactsSource } from "./person-facts.ts";
import { peopleRiderAgeFacts } from "./people-adapter.ts";
import type { ConfirmationPhase, LegIntent, LegName, LegState } from "./results.ts";

import { riderWords, type RiderWord } from "./request-words.ts";
export { riderWords, type RiderWord } from "./request-words.ts";

export interface RequestLegView {
  leg: LegName;
  intent: LegIntent;
  state: LegState | null;
  words: RiderWord | null;
}

export interface RideRequestView {
  requestId: string;
  version: number;
  confirmationPhase: ConfirmationPhase;
  occurrence: {
    occurrenceId: string;
    localDate: string;
    start: string;
    venue: string;
    status: string;
    revision: number;
    /** BL-025 A3: the Sunday changed after this request was made; show the new time with a change notice. */
    changedSinceRequest: boolean;
  };
  /** Each named rider and their effective answer under `rule.own_answer` (null: no answer yet). */
  riders: { personId: string; displayName: string; answer: AnswerValue | null }[];
  pickup: { addressLine: string };
  legs: RequestLegView[];
  /** BL-022 A3: a requested change to a published pickup, shown as "requested" until a driver says YES. */
  pickupChange: { words: "requested"; oldPickupKept: boolean; proposed: string } | null;
  /** The viewer's own seat (BL-024 G3): whether the Saturday text failed, and when to reply by. */
  mySeat: {
    onRequest: boolean;
    askUndelivered: boolean;
    replyBy: string | null;
    nextStep: "reply_by_close" | "reply_yes_or_web" | null;
  };
}

/** `term.rider_words`: an unmet leg reads "not arranged yet", or "with leaders" once a leader item exists for it. */
const pad = (value: number) => String(value).padStart(2, "0");

export async function readRideRequestView(
  tx: Tx,
  authorized: AuthorizedContext,
  requestId: string,
  facts: RiderAgeFactsSource = peopleRiderAgeFacts,
): Promise<RideRequestView | null> {
  const tenantId = authorized.tenantId;
  const requests = await tx.query<{
    occurrence_id: string;
    requested_by: string;
    version: number;
    confirmation_phase: ConfirmationPhase;
    address_line: string;
    occurrence_revision: number;
  }>(
    `SELECT r.occurrence_id::text, r.requested_by::text, r.version, r.confirmation_phase, p.address_line, r.occurrence_revision
     FROM ride_request r
     JOIN pickup_snapshot p ON p.tenant_id = r.tenant_id AND p.snapshot_id = r.pickup_snapshot_id
     WHERE r.tenant_id = $1::uuid AND r.request_id = $2::uuid`,
    [tenantId, requestId],
  );
  const request = requests[0];
  if (!request) {
    return null;
  }
  const riders = await tx.query<{ person_id: string; display_name: string }>(
    `SELECT rp.person_id::text, pe.display_name
     FROM request_person rp
     JOIN person pe ON pe.person_id = rp.person_id
     WHERE rp.tenant_id = $1::uuid AND rp.request_id = $2::uuid
     ORDER BY pe.display_name, rp.person_id`,
    [tenantId, requestId],
  );
  const viewer = authorized.actorId;
  if (request.requested_by !== viewer && !riders.some((rider) => rider.person_id === viewer)) {
    return null;
  }
  const occurrence = await readOccurrence(tx, tenantId, request.occurrence_id);
  if (!occurrence) {
    return null;
  }
  const legs = await tx.query<{ leg: LegName; intent: LegIntent; state: LegState | null }>(
    `SELECT leg, intent, state FROM request_leg
     WHERE tenant_id = $1::uuid AND request_id = $2::uuid
     ORDER BY CASE leg WHEN 'outbound' THEN 0 ELSE 1 END`,
    [tenantId, requestId],
  );
  const { year, month, day } = occurrence.localDate;
  const undelivered = await tx.query<{ found: number }>(
    `SELECT 1 AS found FROM leader_call_item
     WHERE tenant_id = $1::uuid AND occurrence_id = $2::uuid AND person_id = $3::uuid
       AND reason = 'ask_undelivered' AND resolved_at IS NULL`,
    [tenantId, occurrence.occurrenceId, viewer],
  );
  const answerRows = await tx.query<{ person_id: string; value: AnswerValue; answered_by: string; received_at: Date; recorded_seq: string }>(
    `SELECT person_id::text, value, answered_by::text, received_at, recorded_seq::text
     FROM request_answer WHERE tenant_id = $1::uuid AND request_id = $2::uuid`,
    [tenantId, requestId],
  );
  const answers = answerRows.map((row) => ({
    personId: row.person_id,
    value: row.value,
    answeredBy: row.answered_by,
    receivedAt: new Date(row.received_at),
    seq: Number(row.recorded_seq),
  }));
  const freshFrom = occurrence.freshAnswersFrom?.getTime();
  const currentAnswers = freshFrom === undefined ? answers : answers.filter((answer) => answer.receivedAt.getTime() >= freshFrom);
  const riderFacts = await facts.read(tx, tenantId, riders.map((rider) => rider.person_id), localDateKey(occurrence.localDate));
  const leaderItems = await tx.query<{ found: number }>(
    `SELECT 1 AS found FROM leader_call_item i
     WHERE i.tenant_id = $1::uuid AND i.occurrence_id = $2::uuid AND i.resolved_at IS NULL
       AND (i.person_id = $3::uuid OR i.person_id IN (SELECT person_id FROM request_person WHERE tenant_id = $1::uuid AND request_id = $4::uuid))
     LIMIT 1`,
    [tenantId, occurrence.occurrenceId, request.requested_by, requestId],
  );
  const withLeaders = leaderItems.length > 0;
  const awaiting = legs.some((leg) => leg.state === "awaiting_confirmation");
  const excluded = legs.some((leg) => leg.state === "excluded_no_reply");
  const close = clockInstant(occurrenceClocks(occurrence, new Date(0)), "ordinary_close");
  return {
    requestId,
    version: request.version,
    confirmationPhase: request.confirmation_phase,
    occurrence: {
      occurrenceId: occurrence.occurrenceId,
      localDate: `${year}-${pad(month)}-${pad(day)}`,
      start: `${pad(occurrence.start.hour)}:${pad(occurrence.start.minute)}`,
      venue: occurrence.venue,
      status: occurrence.status,
      revision: occurrence.revision,
      changedSinceRequest: occurrence.revision > request.occurrence_revision,
    },
    riders: riders.map((rider) => {
      const fact = riderFacts.get(rider.person_id);
      return {
        personId: rider.person_id,
        displayName: rider.display_name,
        // Without the rider fact, own-answer/child precedence is unknown, not an adult default.
        answer: fact ? effectiveAnswer(rider.person_id, fact.isChild, request.requested_by, currentAnswers)?.value ?? null : null,
      };
    }),
    pickup: { addressLine: request.address_line },
    legs: legs.map((leg) => ({ ...leg, words: riderWords(leg.state, withLeaders) })),
    pickupChange: await pendingPickupChange(tx, tenantId, requestId),
    mySeat: {
      onRequest: riders.some((rider) => rider.person_id === viewer),
      askUndelivered: undelivered.length > 0,
      replyBy: awaiting ? close.toISOString() : null,
      nextStep: awaiting ? "reply_by_close" : excluded ? "reply_yes_or_web" : null,
    },
  };
}
