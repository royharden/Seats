/**
 * `rule.rider_ask_audience`: the Saturday ask goes to a rider with an open request for this
 * Sunday, a standing ride, or a ride in the last four weeks, unless they declined this week.
 * Returns people, not messages: WP-06 owns channel, consent gating, the one reminder and sending.
 * Children follow the adult who requested and assisted riders answer through their companionship,
 * so neither is asked directly. Standing rides join this list in the standing-ride slice.
 */
import { readOccurrence } from "@seats/calendar";
import type { Tx } from "@seats/db";
import type { AuthorizedContext } from "@seats/shared";
import { effectiveAnswer, type AnswerRecord, type AnswerValue } from "./answers.ts";
import { CAPABILITY, type MemberFactSource } from "./member-facts-placeholder.ts";
import { integratedAgeFacts } from "./people-adapter.ts";
import { type RecentRideSource } from "./recent-rides-placeholder.ts";

import { unavailableRecentRides } from "./residual-providers.ts";

export type AudienceReason = "open_request" | "recent_ride" | "standing_ride";

export interface AudienceMember {
  personId: string;
  reasons: AudienceReason[];
  textConsent: boolean;
}

export type AudienceResult = { family: "listed"; members: AudienceMember[]; unknownFacts: string[] } | { family: "missing_fact"; fact: "recent_rides" } | { family: "forbidden" };

export interface AudienceDependencies {
  facts: MemberFactSource;
  recentRides: RecentRideSource;
}

export const placeholderAudienceDependencies: AudienceDependencies = {
  facts: integratedAgeFacts,
  recentRides: unavailableRecentRides,
};

const pad = (value: number) => String(value).padStart(2, "0");

export async function saturdayAskAudience(
  tx: Tx,
  authorized: AuthorizedContext,
  occurrenceId: string,
  deps: AudienceDependencies = placeholderAudienceDependencies,
): Promise<AudienceResult> {
  if (!authorized.capabilities.includes(CAPABILITY.messagingWorker)) {
    return { family: "forbidden" };
  }
  const tenantId = authorized.tenantId;
  const occurrence = await readOccurrence(tx, tenantId, occurrenceId);
  if (!occurrence || occurrence.status !== "scheduled") {
    return { family: "listed", members: [], unknownFacts: [] };
  }
  const sunday = `${occurrence.localDate.year}-${pad(occurrence.localDate.month)}-${pad(occurrence.localDate.day)}`;
  const history = await deps.recentRides.ridersInFourWeeksBefore(tx, tenantId, sunday);
  if (history.kind === "unavailable") return { family: "missing_fact", fact: "recent_rides" };
  const recent = history.personIds;
  const named = await tx.query<{ request_id: string; person_id: string; requested_by: string; open_legs: string }>(
    `SELECT r.request_id::text, rp.person_id::text, r.requested_by::text,
            (SELECT count(*) FROM request_leg l
              WHERE l.tenant_id = r.tenant_id AND l.request_id = r.request_id
                AND l.intent = 'required' AND l.state <> 'cancelled')::text AS open_legs
     FROM ride_request r
     JOIN request_person rp ON rp.tenant_id = r.tenant_id AND rp.request_id = r.request_id
     WHERE r.tenant_id = $1::uuid AND r.occurrence_id = $2::uuid`,
    [tenantId, occurrenceId],
  );
  const answers = await tx.query<{ request_id: string; person_id: string; value: AnswerValue; answered_by: string; received_at: Date; recorded_seq: string }>(
    `SELECT a.request_id::text, a.person_id::text, a.value, a.answered_by::text, a.received_at, a.recorded_seq::text
     FROM request_answer a
     JOIN ride_request r ON r.tenant_id = a.tenant_id AND r.request_id = a.request_id
     WHERE a.tenant_id = $1::uuid AND r.occurrence_id = $2::uuid`,
    [tenantId, occurrenceId],
  );
  // Standing rides in force for this Sunday: not stopped, review not lapsed, not left out.
  const standing = (
    await tx.query<{ participant_id: string }>(
      `SELECT s.participant_id::text FROM standing_ride s
       WHERE s.tenant_id = $1::uuid AND s.series_id = $2::uuid AND s.stopped_at IS NULL
         AND s.since <= $3::date AND s.review_due >= $3::date
         AND NOT EXISTS (SELECT 1 FROM standing_exclusion e
                         WHERE e.tenant_id = s.tenant_id AND e.standing_id = s.standing_id AND e.local_date = $3::date)`,
      [tenantId, occurrence.seriesId, sunday],
    )
  ).map((row) => row.participant_id);
  const people = new Set<string>([...named.map((row) => row.person_id), ...recent, ...standing]);
  const facts = await deps.facts.read(tx, tenantId, [...people], sunday);
  const unknownFacts = [...people].filter((personId) => !facts.has(personId)).sort();

  const declinedThisWeek = new Set<string>();
  const reasons = new Map<string, Set<AudienceReason>>();
  const add = (personId: string, reason: AudienceReason) => {
    const set = reasons.get(personId) ?? new Set<AudienceReason>();
    set.add(reason);
    reasons.set(personId, set);
  };
  for (const row of named) {
    const records: AnswerRecord[] = answers
      .filter((answer) => answer.request_id === row.request_id)
      .map((answer) => ({
        personId: answer.person_id,
        value: answer.value,
        answeredBy: answer.answered_by,
        receivedAt: new Date(answer.received_at),
        seq: Number(answer.recorded_seq),
      }));
    const fact = facts.get(row.person_id);
    if (!fact) continue;
    const isChild = fact.isChild;
    if (effectiveAnswer(row.person_id, isChild, row.requested_by, records)?.value === "no") {
      declinedThisWeek.add(row.person_id);
    } else if (Number(row.open_legs) > 0) {
      add(row.person_id, "open_request");
    }
  }
  for (const personId of recent) {
    add(personId, "recent_ride");
  }
  for (const personId of standing) {
    add(personId, "standing_ride");
  }
  const members: AudienceMember[] = [];
  for (const [personId, set] of [...reasons.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const fact = facts.get(personId);
    // No phone: the standing ride is kept through the contact, who does not get the Saturday ask (source default).
    if (!fact || declinedThisWeek.has(personId) || fact.isChild || fact.assisted || !fact.hasPhone) {
      continue;
    }
    members.push({ personId, reasons: [...set].sort(), textConsent: fact.textConsent });
  }
  return { family: "listed", members, unknownFacts };
}
