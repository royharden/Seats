/** Persist the canonical normalizer's actual promises on the caller's original
 * publication Tx. This helper grants no purpose, locks, policy or source facts;
 * the repository and concrete source port must establish those separately. */
import { canonicalDigest } from "../../../shared/src/digest.ts";
import { assignmentTimingDigest, validNormalizedTiming, type NormalizedAssignmentTiming, type ReadAssignmentTiming } from "./assignment-timing.ts";
import type { PersistedAssignment, PublicationTx } from "./publication-sql.ts";
import { PublicationUnavailable, type PlanWrite } from "./sunday-publication.ts";

const uuid = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const ids = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.every(uuid) && new Set(v).size === v.length;
const sameIds = (a: readonly string[], b: readonly string[]) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
const numeric = (v: unknown, min = 0): number => {
  if (typeof v !== "string" || !/^(0|[1-9][0-9]*)$/.test(v) || !Number.isSafeInteger(Number(v)) || Number(v) < min) throw new PublicationUnavailable();
  return Number(v);
};
function frozen<T>(value: T): T {
  const seen = new Set<object>();
  const visit = (item: unknown) => {
    if (!item || typeof item !== "object" || seen.has(item)) return;
    seen.add(item); for (const child of Object.values(item)) visit(child); Object.freeze(item);
  };
  visit(value); return value;
}
const unavailable = (): never => { throw new PublicationUnavailable(); };

/** Existing source rows are never silently overwritten or revived. Scope,
 * current cause epochs and exact profile subjects are checked in actual SQL;
 * no membership is demanded of a rider/ride-along subject. */
export const PERSIST_PUBLICATION_TIMING_SQL = `/* dispatch:persist-normalized-assignment-timing */
 UPDATE public.dispatch_assignment_leg AS a SET
 stop_position=$16,timing_departure_at=$18::timestamptz,promised_pickup_offset_minutes=$19,
 promised_dropoff_offset_minutes=$20,ready_from_at=$21::timestamptz,ready_until_at=$22::timestamptz,
 promised_leg_end_at=$23::timestamptz,timing_timezone=$24,timing_fact_id=$25::uuid,timing_source_revision=$26,
 timing_matrix_revision=$27,timing_matrix_digest=$28,timing_effective_config_revision=$29,
 timing_policy_revision=$30,timing_policy_source_ref=$31,timing_qualification=$32,timing_projection_revision=$33
 FROM public.dispatch_route r JOIN public.dispatch_plan p ON p.tenant_id=r.tenant_id AND p.plan_id=r.plan_id AND p.occurrence_id=r.occurrence_id
 JOIN public.occurrence o ON o.tenant_id=p.tenant_id AND o.occurrence_id=p.occurrence_id
 WHERE a.tenant_id=$1::uuid AND a.occurrence_id=$2::uuid AND a.assignment_id=$3::uuid AND a.route_id=$4::uuid AND a.active
 AND r.tenant_id=a.tenant_id AND r.route_id=a.route_id AND r.occurrence_id=a.occurrence_id AND r.direction=a.direction
 AND r.plan_id=$5::uuid AND p.plan_revision=$6 AND p.proposal_id=$7::uuid AND p.published_by=$8::uuid
 AND o.status='scheduled' AND o.publication_revision=$6 AND o.revision=$9 AND o.input_version=$10 AND o.progress_version=$11
 AND ARRAY(SELECT ap.person_id FROM public.dispatch_assignment_person ap WHERE ap.tenant_id=a.tenant_id AND ap.assignment_id=a.assignment_id
   AND ap.occurrence_id=a.occurrence_id ORDER BY ap.person_id)=$12::uuid[]
 AND NOT EXISTS(SELECT 1 FROM public.dispatch_assignment_person ap WHERE ap.tenant_id=a.tenant_id AND ap.assignment_id=a.assignment_id AND NOT ap.active)
 AND r.driver_person_id=$13::uuid AND a.direction=$14 AND a.request_id=$15::uuid
 AND EXISTS(SELECT 1 FROM public.dispatch_stop s WHERE s.tenant_id=a.tenant_id AND s.route_id=a.route_id AND s.position=$16 AND s.offset_minutes=$17)
 AND ROW(a.stop_position,a.timing_departure_at,a.promised_pickup_offset_minutes,a.promised_dropoff_offset_minutes,
   a.ready_from_at,a.ready_until_at,a.promised_leg_end_at,a.timing_timezone,a.timing_fact_id,a.timing_source_revision,
   a.timing_matrix_revision,a.timing_matrix_digest,a.timing_effective_config_revision,a.timing_policy_revision,
   a.timing_policy_source_ref,a.timing_qualification,a.timing_projection_revision,a.timing_revoked_at) IS NULL
 AND current_setting('seats.tenant_id',true)=$1::text AND current_setting('seats.actor_id',true)=$8::text
 AND current_setting('transaction_isolation')='read committed' AND current_user='seats_app' AND session_user='seats_app'
 RETURNING a.assignment_id::text AS assignment_id`;

export interface PersistedPublicationTiming {
  /** Re-enter the SAME real source/policy reader after remaining publication
   * awaits and before returning, while the original Tx/guards are still held. */
  assertCurrent(): Promise<void>;
}

export async function persistPublicationAssignmentTiming(tx: PublicationTx, submitted: PlanWrite, planId: string,
  submittedAssignments: readonly PersistedAssignment[], readTiming: ReadAssignmentTiming): Promise<PersistedPublicationTiming> {
  if (typeof tx?.query !== "function" || typeof readTiming !== "function") { if (process.env.SEATS_ENV === "local") console.warn("local-ride-check timing-write-63"); return unavailable(); }
  const query = tx.query.bind(tx), read = readTiming;
  const plan = frozen(structuredClone(submitted)), assignments = frozen(structuredClone(submittedAssignments));
  if (![plan.tenantId,plan.occurrenceId,plan.actorId,plan.proposalId,planId].every(uuid) || !Array.isArray(assignments)
    || !Array.isArray(plan.routes) || !Array.isArray(plan.routeDetails)) { if (process.env.SEATS_ENV === "local") console.warn("local-ride-check timing-write-67"); return unavailable(); }
  const revision = numeric(plan.revisions.plan) + 1;
  if (!Number.isSafeInteger(revision)) { if (process.env.SEATS_ENV === "local") console.warn("local-ride-check timing-write-69"); return unavailable(); }
  const occurrence = numeric(plan.revisions.occurrence,1), input = numeric(plan.revisions.input), progress = numeric(plan.revisions.progress);
  if (new Set(assignments.map(a => a.assignmentId)).size !== assignments.length
    || assignments.some(a => ![a.assignmentId,a.routeId,a.requestId,a.driverId].every(uuid) || !ids(a.personIds)
      || !["outbound","return"].includes(a.direction))) { if (process.env.SEATS_ENV === "local") console.warn("local-ride-check timing-write-73"); return unavailable(); }

  const expected = new Map(assignments.map(a => {
    const detail = plan.routeDetails.filter(d => d.legs.some(l => l.requestId===a.requestId && l.direction===a.direction));
    if (detail.length!==1) { if (process.env.SEATS_ENV === "local") console.warn("local-ride-check timing-write-77"); return unavailable(); }
    const d = detail[0]!, legs = d.legs.filter(l => l.requestId===a.requestId && l.direction===a.direction);
    const routes = plan.routes.filter(r => r.offerId===d.offerId && r.driverId===a.driverId && r.direction===a.direction);
    if (legs.length!==1 || routes.length!==1 || !sameIds(legs[0]!.personIds,a.personIds)) { if (process.env.SEATS_ENV === "local") console.warn("local-ride-check timing-write-80"); return unavailable(); }
    const position = d.legs.indexOf(legs[0]!), stop = d.stops[position], route = routes[0]!;
    if (!stop || !Number.isFinite(stop.offsetMinutes) || stop.offsetMinutes<0 || route.timingQuality!=="exact"
      || route.totalMinutes===null || !Number.isFinite(route.totalMinutes) || route.totalMinutes<stop.offsetMinutes) { if (process.env.SEATS_ENV === "local") console.warn("local-ride-check timing-write-83"); return unavailable(); }
    return [a.assignmentId, {assignment:a,position,stopOffset:stop.offsetMinutes,
      pickup:a.direction==="outbound"?stop.offsetMinutes:0,dropoff:a.direction==="outbound"?route.totalMinutes:stop.offsetMinutes}] as const;
  }));
  const observe = async () => {
    const observed = await read(tx,plan,planId,assignments);
    if (!Array.isArray(observed) || observed.length!==assignments.length) { if (process.env.SEATS_ENV === "local") console.warn("local-ride-check timing-write-89"); return unavailable(); }
    const values = [...structuredClone(observed)], seen = new Set<string>();
    for (const value of values) {
      if (!value || typeof value!=="object" || seen.has(value.assignmentId)) { if (process.env.SEATS_ENV === "local") console.warn("local-ride-check timing-write-92"); return unavailable(); }
      const e = expected.get(value.assignmentId); if (!e) { if (process.env.SEATS_ENV === "local") console.warn("local-ride-check timing-write-93"); return unavailable(); } seen.add(value.assignmentId);
      if (!validNormalizedTiming(value) || value.stopPosition!==e.position || value.pickupOffsetMinutes!==e.pickup || value.dropoffOffsetMinutes!==e.dropoff
        || value.effectiveConfigRevision!==plan.revisions.config
        || !uuid(value.factId) || ![value.departureAt,value.readyFromAt,value.readyUntilAt,value.promisedLegEndAt,value.timeZone,
          value.matrixRevision,value.policyRevision,value.policySourceRef].every(v=>typeof v==="string" && !!v.trim())
        || assignmentTimingDigest({tenantId:plan.tenantId,occurrenceId:plan.occurrenceId,planId,
          driverId:e.assignment.driverId,personIds:e.assignment.personIds},value)!==value.projectionRevision) { if (process.env.SEATS_ENV === "local") console.warn("local-ride-check timing-write-99"); return unavailable(); }
      try { new Intl.DateTimeFormat("en",{timeZone:value.timeZone}); } catch { { if (process.env.SEATS_ENV === "local") console.warn("local-ride-check timing-write-100"); return unavailable(); } }
      const departure=Date.parse(value.departureAt), pickup=departure+value.pickupOffsetMinutes*60000;
      if (Date.parse(value.readyFromAt)>pickup || pickup>Date.parse(value.readyUntilAt)
        || Math.abs(Date.parse(value.promisedLegEndAt)-(departure+value.dropoffOffsetMinutes*60000))>=1) { if (process.env.SEATS_ENV === "local") console.warn("local-ride-check timing-write-103"); return unavailable(); }
    }
    return frozen(values.sort((a,b)=>a.assignmentId.localeCompare(b.assignmentId)));
  };
  const before = await observe(), identity = canonicalDigest(before);
  for (const value of before) {
    const e=expected.get(value.assignmentId)!, a=e.assignment;
    const rows=await query<{assignment_id:string}>(PERSIST_PUBLICATION_TIMING_SQL,[plan.tenantId,plan.occurrenceId,a.assignmentId,a.routeId,
      planId,revision,plan.proposalId,plan.actorId,occurrence,input,progress,[...a.personIds].sort(),a.driverId,a.direction,a.requestId,
      value.stopPosition,e.stopOffset,value.departureAt,value.pickupOffsetMinutes,value.dropoffOffsetMinutes,value.readyFromAt,value.readyUntilAt,
      value.promisedLegEndAt,value.timeZone,value.factId,value.sourceRevision,value.matrixRevision,value.matrixDigest,value.effectiveConfigRevision,
      value.policyRevision,value.policySourceRef,value.qualification,value.projectionRevision]);
    if(rows.length!==1 || rows[0]!.assignment_id!==a.assignmentId) { if (process.env.SEATS_ENV === "local") console.warn("local-ride-check timing-write-115"); return unavailable(); }
  }
  return Object.freeze({async assertCurrent(){if(canonicalDigest(await observe())!==identity) { if (process.env.SEATS_ENV === "local") console.warn("local-ride-check timing-write-117"); return unavailable(); }}});
}
