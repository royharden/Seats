import type { Tx } from "@seats/db";
import { effectiveAnswer, type AnswerRecord } from "./answer-rules.ts";
import { riderWords } from "./request-words.ts";
import type { LegIntent, LegName, LegState } from "./results.ts";
import type { RideRequestView } from "./view.ts";
import { storedInputVersion } from "./matching-demand-sql.ts";

export type StoredRequestView = Pick<RideRequestView, "requestId" | "version" | "occurrence" | "riders" | "pickup" | "legs"> & { inputVersion: string };
export type StoredRequestStatus = { kind: "ready"; view: StoredRequestView }
  | { kind: "neutral" } | { kind: "unavailable" };
export interface CurrentRequestPrincipal { tenantId: string; actorId: string; revision: string }
export interface StoredRequestDependencies {
  /** Current server session/seat authority, not a browser-submitted principal. */
  currentPrincipal(tx: Tx): Promise<CurrentRequestPrincipal | null>;
  /** Each subject needs CURRENT read authority; being the old requester cannot
   * preserve former guardian/household access. Age alone grants nothing. */
  currentRiderFacts(tx: Tx, tenantId: string, ids: readonly string[], on: string): Promise<ReadonlyMap<string, { isChild: boolean; authorized: boolean }>>;
  /** null means leader handoff is unknown: display unavailable rather than false. */
  withLeaders(tx: Tx, tenantId: string, requestId: string, leg: LegName): Promise<boolean | null>;
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Read-only current requester projection using ONLY 0006/0007 tables.
 * Named-rider/guardian/assisted audiences and assignment details require separate
 * reviewed grants; this narrow adapter grants only the requester access.
 * No leader-item, pickup-change or provisional member-fact table is assumed.
 */
export async function readOwnStoredRequestStatus(tx: Tx, requestId: string, deps: StoredRequestDependencies,
  expectedVersion?: number): Promise<StoredRequestStatus> {
  if (!uuid.test(requestId)) return { kind: "neutral" };
  try {
    const principal = await deps.currentPrincipal(tx);
    if (!principal || !uuid.test(principal.tenantId) || !uuid.test(principal.actorId) || !principal.revision.trim()) return { kind: "neutral" };
    const rows = await tx.query<{ request_id: string; version: number; occurrence_id: string; occurrence_revision: number;
      local_date: string; start_local: string; venue: string; status: string; revision: number; input_version: number;
      fresh_answers_from: Date | null; address_line: string }>(
      `SELECT r.request_id::text, r.version, r.occurrence_id::text, r.occurrence_revision,
              o.local_date::text, to_char(o.start_local,'HH24:MI') AS start_local, o.venue,
              o.status, o.revision, o.input_version, o.fresh_answers_from, p.address_line
       FROM ride_request r JOIN occurrence o ON o.tenant_id=r.tenant_id AND o.occurrence_id=r.occurrence_id
       JOIN pickup_snapshot p ON p.tenant_id=r.tenant_id AND p.snapshot_id=r.pickup_snapshot_id
       JOIN membership m ON m.tenant_id=r.tenant_id AND m.person_id=r.requested_by
       WHERE r.tenant_id=$1::uuid AND r.request_id=$2::uuid AND r.requested_by=$3::uuid
         AND r.tenant_id=NULLIF(current_setting('seats.tenant_id',true),'')::uuid
         AND r.requested_by=NULLIF(current_setting('seats.actor_id',true),'')::uuid`,
      [principal.tenantId, requestId, principal.actorId]);
    if (rows.length !== 1) return { kind: "neutral" };
    const row = rows[0]!;
    if (!Number.isSafeInteger(row.version) || row.version < 1 || !row.address_line
      || !["scheduled", "cancelled", "no_meeting"].includes(row.status)) return { kind: "unavailable" };
    if (expectedVersion !== undefined && expectedVersion !== row.version) return { kind: "unavailable" };
    const riders = await tx.query<{ person_id: string; display_name: string; subject_present: boolean }>(
      `SELECT rp.person_id::text, p.display_name,
         (profile.person_id IS NOT NULL AND profile.account_state IN ('record','claimed')) AS subject_present
       FROM request_person rp
       LEFT JOIN people_profile profile ON profile.tenant_id=rp.tenant_id AND profile.person_id=rp.person_id
       LEFT JOIN person p ON p.person_id=rp.person_id
       WHERE rp.tenant_id=$1::uuid AND rp.request_id=$2::uuid ORDER BY rp.person_id`, [principal.tenantId, requestId]);
    // Preserve the complete named party. Missing/merged subject records must
    // hold the projection, never disappear through an inner membership join.
    if (!riders.length || new Set(riders.map(r => r.person_id)).size !== riders.length
      || riders.some(r => !uuid.test(r.person_id) || r.subject_present !== true || typeof r.display_name !== "string" || !r.display_name.trim())) return { kind: "unavailable" };
    const facts = await deps.currentRiderFacts(tx, principal.tenantId, riders.map(r => r.person_id), row.local_date);
    if (!riders.length || riders.some(r => typeof facts.get(r.person_id)?.isChild !== "boolean")) return { kind: "unavailable" };
    if (riders.some(r => facts.get(r.person_id)?.authorized !== true)) return { kind: "neutral" };
    const rawAnswers = await tx.query<{ person_id: string; value: "yes" | "no"; answered_by: string; received_at: Date; recorded_seq: string }>(
      `SELECT person_id::text, value, answered_by::text, received_at, recorded_seq::text
       FROM request_answer WHERE tenant_id=$1::uuid AND request_id=$2::uuid`, [principal.tenantId, requestId]);
    const fresh = row.fresh_answers_from === null ? null : new Date(row.fresh_answers_from);
    if (fresh && !Number.isFinite(fresh.getTime())) return { kind: "unavailable" };
    const answers: AnswerRecord[] = rawAnswers.map(a => ({ personId: a.person_id, value: a.value, answeredBy: a.answered_by,
      receivedAt: new Date(a.received_at), seq: Number(a.recorded_seq) }));
    if (answers.some(a => !Number.isFinite(a.receivedAt.getTime()) || !Number.isSafeInteger(a.seq)
      || a.seq < 0 || !["yes", "no"].includes(a.value))) return { kind: "unavailable" };
    const currentAnswers = fresh ? answers.filter(a => a.receivedAt >= fresh) : answers;
    const legs = await tx.query<{ leg: LegName; intent: LegIntent; state: LegState | null }>(
      `SELECT leg, intent, state FROM request_leg WHERE tenant_id=$1::uuid AND request_id=$2::uuid
       ORDER BY CASE leg WHEN 'outbound' THEN 0 ELSE 1 END`, [principal.tenantId, requestId]);
    if (legs.length !== 2 || new Set(legs.map(l => l.leg)).size !== 2 || legs.some(l =>
      !["outbound", "return"].includes(l.leg) || !["required", "declined"].includes(l.intent)
      || (l.intent === "declined") !== (l.state === null)
      || (l.state !== null && !["awaiting_confirmation", "confirmed", "excluded_no_reply", "late_pending", "assigned", "unmet", "cancelled"].includes(l.state)))) return { kind: "unavailable" };
    const handoffs = new Map<LegName, boolean | null>();
    for (const leg of legs) {
      if (leg.state === "unmet") handoffs.set(leg.leg, await deps.withLeaders(tx, principal.tenantId, requestId, leg.leg));
    }
    const current = await deps.currentPrincipal(tx);
    if (!current || current.tenantId !== principal.tenantId || current.actorId !== principal.actorId || current.revision !== principal.revision) return { kind: "neutral" };
    // Guard the multi-query read: source commands must bump request/occurrence versions.
    const versions = await tx.query<{ version: number; input_version: number; revision: number }>(
      `SELECT r.version, o.input_version, o.revision FROM ride_request r
       JOIN occurrence o ON o.tenant_id=r.tenant_id AND o.occurrence_id=r.occurrence_id
       WHERE r.tenant_id=$1::uuid AND r.request_id=$2::uuid AND r.requested_by=$3::uuid`, [principal.tenantId, requestId, principal.actorId]);
    if (versions.length !== 1 || versions[0]!.version !== row.version || versions[0]!.input_version !== row.input_version
      || versions[0]!.revision !== row.revision) return { kind: "unavailable" };
    return { kind: "ready", view: { requestId, version: row.version, inputVersion: storedInputVersion(row.input_version),
      occurrence: { occurrenceId: row.occurrence_id, localDate: row.local_date, start: row.start_local, venue: row.venue,
        status: row.status, revision: row.revision, changedSinceRequest: row.revision > row.occurrence_revision },
      pickup: { addressLine: row.address_line }, riders: riders.map(r => ({ personId: r.person_id, displayName: r.display_name,
        answer: effectiveAnswer(r.person_id, facts.get(r.person_id)!.isChild, principal.actorId, currentAnswers)?.value ?? null })),
      legs: legs.map(l => ({ ...l, words: (l.state === "unmet" && handoffs.get(l.leg) === null)
        || (l.state === "assigned" && row.revision !== row.occurrence_revision)
        ? null : riderWords(l.state, handoffs.get(l.leg) === true) })) } };
  } catch { return { kind: "unavailable" }; }
}
