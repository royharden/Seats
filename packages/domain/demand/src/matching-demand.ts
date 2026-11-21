import type { Tx } from "@seats/db";
import { riderStandings, type AnswerRecord, type AnswerValue } from "./answer-rules.ts";
import { assertIsoDate } from "../../people/src/dates.ts";
import type { ConfirmationPhase, LegName, LegState } from "./results.ts";
import type { ConfirmedDemandSnapshot, Occupant, PlaceRef, SundayMatchScope } from "./matching-demand-contract.ts";

/** All ports are PROVISIONAL. Foundation must establish current effective authority,
 * canonical input-version conversion and a stable authorized snapshot in this SAME Tx.
 * No default auth/people/place adapter, SQL locks or publication authorization implied.
 */
export interface DemandSnapshotGrant {
  allowed: true; scope: SundayMatchScope; authorityRevision: string;
  status: "scheduled" | "cancelled" | "no_meeting";
  localDate: string; freshAnswersFrom: Date | null; resolveCutoff: Date;
  occurrenceRevision?: number;
}
export interface MatchingRiderFacts { authorized: boolean; isChild: boolean | null; occupant: Occupant | null }
/** Stored confirmed-leg context, before any published assignment exists. The
 * requester remains the record owner; it is never the authenticated principal. */
export interface MatchingRiderRequestContext {
  requestId: string; direction: LegName; occurrenceRevision: number;
}
export interface ConfirmedDemandPorts {
  currentSnapshot(scope: SundayMatchScope, tx: Tx): Promise<DemandSnapshotGrant | null>;
  riderFacts(grant: DemandSnapshotGrant, tx: Tx, requesterId: string, personIds: readonly string[],
    context: Readonly<MatchingRiderRequestContext>): Promise<ReadonlyMap<string, MatchingRiderFacts>>;
  bookedPlace(grant: DemandSnapshotGrant, tx: Tx, snapshotId: string): Promise<{ available: true; place: PlaceRef | null } | { available: false }>;
  speakerFlag(grant: DemandSnapshotGrant, tx: Tx, requestId: string): Promise<boolean | null>;
  /** Unknown/expired eight-week review cannot supply standing confirmation. */
  standingReview?(grant: DemandSnapshotGrant, tx: Tx, requestId: string): Promise<boolean | null>;
}
export type ConfirmedDemandRead = { ok: true; snapshot: ConfirmedDemandSnapshot }
  | { ok: false; reason: "denied" | "scope_mismatch" | "stale_snapshot" | "missing_facts" | "current_plan_unresolved" | "unavailable" };
const hold = (reason: Exclude<ConfirmedDemandRead, { ok: true }>["reason"]): ConfirmedDemandRead => ({ ok: false, reason });
const text = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
const instant = (v: unknown): v is Date => v instanceof Date && Number.isFinite(v.getTime());
const positive = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 1;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
function calendarDate(v: unknown): v is string {
  if (typeof v !== "string") return false;
  try { assertIsoDate(v); return true; } catch { return false; }
}
/** Parse only policy fields and clone nested facts. A source-qualified unknown
 * relative household stays null until matching chooses an actual driver. */
function policyOccupant(value: unknown, id: string): Occupant | null {
  if (!object(value) || value.id !== id || value.role !== "rider"
    || (value.sex !== null && value.sex !== "male" && value.sex !== "female")
    || (value.birthDate !== null && !calendarDate(value.birthDate))
    || (value.inDriverHousehold !== null && typeof value.inDriverHousehold !== "boolean")
    || typeof value.seatOccupyingEquipment !== "number" || !Number.isSafeInteger(value.seatOccupyingEquipment)
    || value.seatOccupyingEquipment < 0 || !Array.isArray(value.travelNeeds)) return null;
  const membership = value.householdMembership;
  let householdMembership: Occupant["householdMembership"];
  if (membership !== undefined) {
    if (!object(membership) || (membership.householdId !== null && !text(membership.householdId))
      || !text(membership.sourceRevision)) return null;
    householdMembership = { householdId: membership.householdId, sourceRevision: membership.sourceRevision };
  }
  // Keep the older explicit relative boolean contract, but an unknown before
  // driver selection requires an actual source-qualified membership observation.
  if (value.inDriverHousehold === null && membership === undefined) return null;
  const suppliedRestraint = value.restraint;
  let restraint: Occupant["restraint"] = null;
  if (suppliedRestraint !== null) {
    if (!object(suppliedRestraint)
      || (suppliedRestraint.kind !== "infant_seat" && suppliedRestraint.kind !== "convertible_seat" && suppliedRestraint.kind !== "booster_seat")
      || (suppliedRestraint.suppliedBy !== "rider" && suppliedRestraint.suppliedBy !== "vehicle")) return null;
    restraint = { kind: suppliedRestraint.kind, suppliedBy: suppliedRestraint.suppliedBy };
  }
  const travelNeeds: Occupant["travelNeeds"][number][] = [];
  for (const need of value.travelNeeds) {
    if (!object(need) || !text(need.code) || typeof need.representable !== "boolean") return null;
    travelNeeds.push({ code: need.code, representable: need.representable });
  }
  return { id, sex: value.sex, birthDate: value.birthDate, role: "rider", inDriverHousehold: value.inDriverHousehold,
    ...(householdMembership === undefined ? {} : { householdMembership }),
    restraint, seatOccupyingEquipment: value.seatOccupyingEquipment, travelNeeds };
}
interface LegRow extends Record<string, unknown> {
  request_id: string; requested_by: string; pickup_snapshot_id: string;
  confirmation_phase: ConfirmationPhase; received_at: Date; leg: LegName; state: LegState;
  required_from: Date | null;
  occurrence_revision: number;
}
/** Internal matching projection only, never serialize raw rows/private pickup text to HTTP.
 * Party/leg IDs use the persisted request UUID and direction; no random identity per read.
 */
export function createConfirmedDemandReader(ports: ConfirmedDemandPorts) {
  return { async confirmedLegsForMatching(scope: SundayMatchScope, tx: Tx): Promise<ConfirmedDemandRead> {
    if (!scope || ![scope.tenantId, scope.occurrenceId, scope.inputVersion].every(text)) return hold("denied");
    const requested = Object.freeze({ tenantId:scope.tenantId,occurrenceId:scope.occurrenceId,inputVersion:scope.inputVersion });
    try {
      const rawGrant = await ports.currentSnapshot(requested, tx);
      if (!rawGrant || rawGrant.allowed !== true) return hold("denied");
      const grant = structuredClone(rawGrant);
      Object.freeze(grant.scope); Object.freeze(grant);
      if (grant.scope.tenantId !== requested.tenantId || grant.scope.occurrenceId !== requested.occurrenceId) return hold("scope_mismatch");
      if (grant.scope.inputVersion !== requested.inputVersion) return hold("stale_snapshot");
      if (grant.status !== "scheduled") return hold("denied");
      if (!text(grant.authorityRevision) || !calendarDate(grant.localDate)
        || (grant.occurrenceRevision !== undefined && !positive(grant.occurrenceRevision))
        || !instant(grant.resolveCutoff) || (grant.freshAnswersFrom !== null && !instant(grant.freshAnswersFrom))) return hold("missing_facts");
      const legs = await tx.query<LegRow>(
        `SELECT r.request_id::text, r.requested_by::text, r.pickup_snapshot_id::text,
                r.confirmation_phase, r.received_at, r.occurrence_revision, l.leg, l.state, l.required_from
         FROM ride_request r JOIN request_leg l ON l.tenant_id=r.tenant_id AND l.request_id=r.request_id
         WHERE r.tenant_id=$1::uuid AND r.occurrence_id=$2::uuid AND l.intent='required'
           AND l.state IN ('confirmed','assigned','unmet') ORDER BY r.request_id,l.leg`,
        [grant.scope.tenantId, grant.scope.occurrenceId]);
      if (legs.some(l => l.state === "assigned" || l.state === "unmet")) return hold("current_plan_unresolved");
      const confirmedLegs: ConfirmedDemandSnapshot["confirmedLegs"][number][] = [];
      const seen = new Set<string>();
      for (const leg of legs) {
        if (!positive(leg.occurrence_revision)) return hold("missing_facts");
        if (grant.occurrenceRevision !== undefined && leg.occurrence_revision !== grant.occurrenceRevision) return hold("stale_snapshot");
        if (leg.confirmation_phase === "standing" && await ports.standingReview?.(grant, tx, leg.request_id) !== true) return hold("missing_facts");
        if (leg.state !== "confirmed" || !text(leg.request_id) || !text(leg.requested_by) || !text(leg.pickup_snapshot_id)
          || !["outbound", "return"].includes(leg.leg) || !instant(new Date(leg.received_at))
          || !["before_ask", "in_window", "after_close", "after_resolve_cutoff", "standing"].includes(leg.confirmation_phase)) return hold("missing_facts");
        const legId = `${leg.request_id}:${leg.leg}`;
        if (seen.has(legId)) return hold("missing_facts"); seen.add(legId);
        const riders = await tx.query<{ person_id: string; subject_present: boolean; active: boolean }>(
          `SELECT p.person_id::text, (profile.person_id IS NOT NULL AND profile.account_state IN ('record','claimed')) AS subject_present,
             COALESCE(rl.active,false) AS active
           FROM request_person p LEFT JOIN people_profile profile ON profile.tenant_id=p.tenant_id AND profile.person_id=p.person_id
           LEFT JOIN request_rider_leg rl ON rl.tenant_id=p.tenant_id AND rl.request_id=p.request_id
             AND rl.person_id=p.person_id AND rl.leg=$3 AND rl.occurrence_id=$4::uuid
           WHERE p.tenant_id=$1::uuid AND p.request_id=$2::uuid ORDER BY p.person_id`,
          [grant.scope.tenantId, leg.request_id, leg.leg, grant.scope.occurrenceId]);
        if (!riders.length || riders.some(r => !text(r.person_id) || r.subject_present !== true || r.active !== true)
          || new Set(riders.map(r=>r.person_id)).size !== riders.length) return hold("missing_facts");
        const ids = riders.map(r => r.person_id);
        const context: Readonly<MatchingRiderRequestContext> = Object.freeze({ requestId: leg.request_id,
          direction: leg.leg, occurrenceRevision: leg.occurrence_revision });
        const facts = await ports.riderFacts(grant, tx, leg.requested_by, Object.freeze([...ids]), context);
        if (facts.size !== ids.length || Array.from(facts.keys()).some(id => !ids.includes(id))) return hold("missing_facts");
        const ageFacts = new Map<string, { isChild: boolean }>();
        const occupants = new Map<string, Occupant>();
        for (const id of ids) {
          const fact = facts.get(id);
          if (!fact || fact.authorized !== true || typeof fact.isChild !== "boolean") return hold("missing_facts");
          const occupant = policyOccupant(fact.occupant, id);
          if (!occupant) return hold("missing_facts");
          occupants.set(id, occupant);
          // Only isChild is read by riderStandings. Other action/consent fields are never fabricated.
          ageFacts.set(id, { isChild: fact.isChild });
        }
        const answerRows = await tx.query<{ person_id: string; value: AnswerValue; answered_by: string; received_at: Date; recorded_seq: string }>(
          `SELECT person_id::text,value,answered_by::text,received_at,recorded_seq::text
           FROM request_answer WHERE tenant_id=$1::uuid AND request_id=$2::uuid`, [grant.scope.tenantId,leg.request_id]);
        const answers: AnswerRecord[] = [];
        for (const row of answerRows) {
          const receivedAt = new Date(row.received_at); const seq = Number(row.recorded_seq);
          if (!text(row.person_id) || !text(row.answered_by) || !["yes","no"].includes(row.value)
            || !instant(receivedAt) || !Number.isSafeInteger(seq) || seq < 0) return hold("missing_facts");
          answers.push({personId:row.person_id,value:row.value,answeredBy:row.answered_by,receivedAt,seq});
        }
        const requiredFrom = leg.required_from === null ? null : new Date(leg.required_from);
        if (requiredFrom !== null && !instant(requiredFrom)) return hold("missing_facts");
        const standings = riderStandings({riders:ids,facts:ageFacts,requesterId:leg.requested_by,answers,
          phase:leg.confirmation_phase,receivedAt:new Date(leg.received_at),freshFrom:grant.freshAnswersFrom});
        // A later added/re-required leg needs fresh confirmation for that leg. Hold where
        // existing aggregate state cannot establish it; never backdate an old outbound YES.
        const coming = standings.filter(s => s.comingSince !== null);
        if (!coming.length || coming.some(s => s.comingSince!.getTime() >= grant.resolveCutoff.getTime()
          || (requiredFrom !== null && s.comingSince!.getTime() < requiredFrom.getTime()))) return hold("missing_facts");
        const members: Occupant[] = [];
        for (const rider of coming) {
          const occupant = occupants.get(rider.personId);
          if (!occupant) return hold("missing_facts");
          members.push(occupant);
        }
        const place = await ports.bookedPlace(grant,tx,leg.pickup_snapshot_id);
        const speakerFlag = await ports.speakerFlag(grant,tx,leg.request_id);
        if (!place.available || typeof speakerFlag !== "boolean" || (place.place !== null
          && (!text(place.place.placeId) || !Number.isInteger(place.place.revision) || place.place.revision < 0))) return hold("missing_facts");
        confirmedLegs.push({legId,partyId:leg.request_id,requestId:leg.request_id,direction:leg.leg,
          members,place:place.place===null?null:{placeId:place.place.placeId,revision:place.place.revision},required:true,speakerFlag});
      }
      const current = await ports.currentSnapshot(requested,tx);
      if (!current || current.allowed !== true || current.status !== "scheduled") return hold("denied");
      if (current.scope.tenantId!==grant.scope.tenantId || current.scope.occurrenceId!==grant.scope.occurrenceId) return hold("scope_mismatch");
      if (current.scope.inputVersion!==grant.scope.inputVersion || current.authorityRevision!==grant.authorityRevision) return hold("stale_snapshot");
      if (current.occurrenceRevision !== grant.occurrenceRevision) return hold("stale_snapshot");
      return {ok:true,snapshot:{scope:{...grant.scope},confirmedLegs}};
    } catch { return hold("unavailable"); }
  }};
}
