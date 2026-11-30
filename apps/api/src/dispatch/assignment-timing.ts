/** D48 owned normalizer over actual stored D50 source. Synthetic runtime facts
 * only, selected by explicit Foundation fixture refs. No timing from commitments.
 * Canonical purpose/occurrence/input/resources are held by publication caller. */
import { canonicalDigest } from "../../../../packages/shared/src/digest.ts";
import { planningConfigRevision, recordedMatrixDigest, type RecordedMatrixSource } from "../../../../packages/domain/dispatch/src/recorded-matrix-source.ts";
import { assignmentTimingDigest, validNormalizedTiming, type ReadAssignmentTiming, type ReadPublicationTimingPolicy, type NormalizedAssignmentTiming } from "../../../../packages/domain/dispatch/src/assignment-timing.ts";
import type { MatrixEntry } from "../../../../packages/geo/src/index.ts";
import { currentDatabaseQuery, readCurrentDatabaseClockWithQuery } from "./current-database-clock.ts";
import {databaseTimestampMicros as micros,observeDatabaseClockBatch} from "../../../../packages/shared/src/database-clock.ts";
import type { PublicationTx } from "../../../../packages/domain/dispatch/src/publication-sql.ts";
export interface StoredAssignmentTimingOptions {
  fixtureRef: string; authorityRef: string; sourceRevision: number;
  readPolicy: ReadPublicationTimingPolicy;
}
export const ASSIGNMENT_TIMING_SOURCE_SQL = `WITH observed AS MATERIALIZED(SELECT clock_timestamp() AS now)
 SELECT a.request_id::text,a.direction,a.route_id::text,r.driver_person_id::text,r.vehicle_id::text,r.offer_id::text,
 (SELECT array_agg(ap.person_id::text ORDER BY ap.person_id) FROM dispatch_assignment_person ap
  JOIN people_profile ms ON ms.tenant_id=ap.tenant_id AND ms.person_id=ap.person_id
  WHERE ap.tenant_id=a.tenant_id AND ap.assignment_id=a.assignment_id AND ap.active) AS person_ids,
 st.place_id,st.place_revision,st.offset_minutes,
 f.fact_id::text,f.source_revision,f.fixture_ref,f.authority_ref,f.provenance_kind,f.provenance_ref,f.persistence_allowed,
 f.departure_at::text,f.reservation_from::text,f.reservation_to::text,f.return_minutes,f.buffer_minutes,f.generated_at::text,f.freshness_expires_at::text,f.source_input_version,
 f.occurrence_revision,f.config_revision,f.effective_config_revision,f.matrix_revision,f.matrix_digest,
 mx.matrix_entries,mx.matrix_profile,mx.matrix_provenance,mx.venue_place_id,mx.venue_place_revision,
 mx.matrix_digest AS stored_matrix_digest,c.config_revision AS actual_config_revision,
 t.timezone,observed.now::text AS database_now,o.input_version,o.publication_revision,
 current_setting('seats.tenant_id',true) AS context_tenant,current_setting('seats.actor_id',true) AS context_actor,
 current_setting('transaction_isolation') AS isolation
 FROM dispatch_assignment_leg a JOIN dispatch_route r ON r.tenant_id=a.tenant_id AND r.route_id=a.route_id AND r.occurrence_id=a.occurrence_id AND r.direction=a.direction
 JOIN dispatch_plan p ON p.tenant_id=r.tenant_id AND p.plan_id=r.plan_id AND p.occurrence_id=r.occurrence_id
 JOIN dispatch_stop st ON st.tenant_id=a.tenant_id AND st.route_id=a.route_id AND st.position=$5
 JOIN supply_offer x ON x.tenant_id=r.tenant_id AND x.offer_id=r.offer_id AND x.occurrence_id=r.occurrence_id
  AND x.driver_person_id=r.driver_person_id AND x.vehicle_id=r.vehicle_id AND x.status='confirmed'
 JOIN supply_offer_leg l ON l.tenant_id=x.tenant_id AND l.offer_id=x.offer_id AND l.leg=r.direction
 JOIN supply_fixture_timing_fact f ON f.tenant_id=l.tenant_id AND f.fact_id=l.timing_fact_id
  AND f.occurrence_id=r.occurrence_id AND f.driver_person_id=r.driver_person_id AND f.vehicle_id=r.vehicle_id AND f.leg=r.direction
 JOIN occurrence o ON o.tenant_id=a.tenant_id AND o.occurrence_id=a.occurrence_id AND o.revision=f.occurrence_revision AND o.status='scheduled'
 JOIN tenant t ON t.tenant_id=o.tenant_id
 JOIN dispatch_planning_context c ON c.tenant_id=o.tenant_id AND c.occurrence_id=o.occurrence_id AND NOT c.held
  AND c.config_revision=f.config_revision AND c.config_authority_ref=f.config_authority_ref AND c.source_input_version<=o.input_version
 JOIN dispatch_recorded_matrix mx ON mx.tenant_id=c.tenant_id AND mx.matrix_revision=c.matrix_revision
  AND mx.matrix_revision=f.matrix_revision AND mx.matrix_digest=f.matrix_digest AND mx.source_authority_ref=f.matrix_source_authority_ref
 JOIN membership md ON md.tenant_id=x.tenant_id AND md.person_id=x.driver_person_id AND 'member'=ANY(md.capabilities)
 JOIN supply_driver_setup s ON s.tenant_id=x.tenant_id AND s.person_id=x.driver_person_id AND s.driving_vehicle_id=x.vehicle_id
  AND s.updated_at=f.setup_updated_at AND s.volunteering='driving' AND s.license_attested_at IS NOT NULL
 JOIN supply_vehicle v ON v.tenant_id=x.tenant_id AND v.vehicle_id=x.vehicle_id AND v.retired_at IS NULL
 JOIN supply_physical_vehicle pv ON pv.vehicle_id=v.vehicle_id AND pv.retired_at IS NULL
  AND pv.revision=f.vehicle_revision AND x.vehicle_revision=f.vehicle_revision
 CROSS JOIN observed
 JOIN household_member hm ON hm.tenant_id=x.tenant_id AND hm.person_id=x.driver_person_id AND hm.household_id=f.household_id
  AND hm.left_on IS NULL AND hm.joined_on<=(observed.now AT TIME ZONE t.timezone)::date
 JOIN household h ON h.tenant_id=hm.tenant_id AND h.household_id=hm.household_id AND h.household_id=v.household_id
  AND h.revision=f.household_revision AND x.household_revision=f.household_revision
 WHERE a.tenant_id=$1::uuid AND a.occurrence_id=$2::uuid AND r.plan_id=$3::uuid AND a.assignment_id=$4::uuid AND a.active
 AND p.plan_revision=o.publication_revision AND x.start_point=f.start_point AND x.earliest_leave=f.earliest_leave
`;
interface Source extends Record<string, unknown> {
 request_id:string;direction:string;route_id:string;driver_person_id:string;vehicle_id:string;offer_id:string;person_ids:string[];
 place_id:string;place_revision:number;offset_minutes:number;fact_id:string;source_revision:number;fixture_ref:string;authority_ref:string;
 provenance_kind:string;provenance_ref:string;persistence_allowed:boolean;departure_at:string;reservation_from:string;reservation_to:string;return_minutes:number;buffer_minutes:number;generated_at:string;freshness_expires_at:string;source_input_version:number;
 occurrence_revision:number;config_revision:string;effective_config_revision:string;matrix_revision:string;matrix_digest:string;stored_matrix_digest:string;
 matrix_entries:MatrixEntry[];matrix_profile:string;matrix_provenance:RecordedMatrixSource["matrixProvenance"];venue_place_id:string;venue_place_revision:number;
 actual_config_revision:string;timezone:string;database_now:string;input_version:number;publication_revision:number;context_tenant:string;context_actor:string;isolation:string;
}
const natural = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const sameIds = (a:readonly string[], b:readonly string[]) => JSON.stringify([...a].sort())===JSON.stringify([...b].sort());
export function createSqlStoredAssignmentTiming(options: StoredAssignmentTimingOptions): ReadAssignmentTiming {
 const { fixtureRef, authorityRef, sourceRevision, readPolicy } = options;
 // Initial and final publication reads reuse one actual Tx. Capture its original
 // method before the first policy await, then retain that receiver and method.
 const queries = new WeakMap<PublicationTx, PublicationTx["query"]>();
 return async (tx, submitted, planId, submittedAssignments) => {
  let query=queries.get(tx);
  // Own-DATA custody only: accessor/inherited/proxy transports are denied
  // without executing getters or traps, and denial poisons the shared original
  // Tx clock history. The raw method is invoked with the original receiver;
  // .bind/.call/.apply on it are never read.
  if(!query){try{query=currentDatabaseQuery(tx);}catch{{ if (process.env.SEATS_ENV === "local") console.warn("local-ride-check timing-78"); return null; }}queries.set(tx,query);}
  const plan = structuredClone(submitted), assignments = structuredClone(submittedAssignments);
  if (!fixtureRef?.trim() || !authorityRef?.trim() || !natural(sourceRevision) || sourceRevision<1 || typeof readPolicy!=="function") { if (process.env.SEATS_ENV === "local") console.warn("local-ride-check timing-80"); return null; }
  const policy = structuredClone(await readPolicy(tx, plan)); if (!policy) { if (process.env.SEATS_ENV === "local") console.warn("local-ride-check timing-81"); return null; }
  if (!policy.revision?.trim() || !policy.sourceRef?.trim() || policy.qualification!=="synthetic-fixture"
    || ![policy.readyWindowBeforeMs,policy.readyWindowAfterMs,policy.graceAfterFinalPromisedLegMs].every(natural)) { if (process.env.SEATS_ENV === "local") console.warn("local-ride-check timing-83"); return null; }
  const normalized: NormalizedAssignmentTiming[] = [];
  const observations: string[] = [], expiries: string[] = [policy.effectiveTo];
  for (const assignment of assignments) {
   const detail = plan.routeDetails.find(d => d.legs.some(l => l.requestId===assignment.requestId && l.direction===assignment.direction)
    && plan.routes.some(r => r.offerId===d.offerId && r.driverId===assignment.driverId));
   const route = detail && plan.routes.find(r => r.offerId===detail.offerId && r.driverId===assignment.driverId && r.direction===assignment.direction);
   const position = detail?.legs.findIndex(l => l.requestId===assignment.requestId && l.direction===assignment.direction) ?? -1;
   const stop = detail?.stops[position];
   if (!detail || !route || !stop || position<0 || route.timingQuality!=="exact" || route.totalMinutes===null
     || !Number.isFinite(route.totalMinutes) || !sameIds(detail.legs[position]!.personIds,assignment.personIds)) { if (process.env.SEATS_ENV === "local") console.warn("local-ride-check timing-93"); return null; }
   const rows = await Reflect.apply(query,tx,[ASSIGNMENT_TIMING_SOURCE_SQL,[plan.tenantId,plan.occurrenceId,planId,assignment.assignmentId,position]]) as Source[];
   if(rows.length!==1){observeDatabaseClockBatch(tx,[]);{ if (process.env.SEATS_ENV === "local") console.warn("local-ride-check timing-95"); return null; }}
   const row=structuredClone(rows[0]!);
   if(!observeDatabaseClockBatch(tx,[row.database_now])){ if (process.env.SEATS_ENV === "local") console.warn("local-ride-check timing-97"); return null; }
   if(row.context_tenant!==plan.tenantId || row.context_actor!==plan.actorId || row.isolation!=="read committed"
    || row.request_id!==assignment.requestId || row.route_id!==assignment.routeId || row.direction!==assignment.direction || row.driver_person_id!==assignment.driverId
    || `${row.offer_id}:${row.direction}`!==route.offerId || !Array.isArray(row.person_ids) || !sameIds(row.person_ids,assignment.personIds)
    || row.place_id!==stop.placeId || row.place_revision!==stop.revision || row.offset_minutes!==stop.offsetMinutes
    || !natural(row.input_version) || String(row.input_version)!==plan.revisions.input || !natural(row.publication_revision) || String(row.publication_revision)!==String(Number(plan.revisions.plan)+1)
    || !natural(row.source_input_version) || row.source_input_version>row.input_version || String(row.occurrence_revision)!==plan.revisions.occurrence
    || row.fixture_ref!==fixtureRef || row.authority_ref!==authorityRef || row.source_revision!==sourceRevision || !row.fact_id
    || row.provenance_kind!=="synthetic_fixture" || !row.provenance_ref || row.persistence_allowed!==true || row.matrix_provenance!=="synthetic_external_estimate"){ if (process.env.SEATS_ENV === "local") console.warn("local-ride-check timing-105"); return null; }
   try {
    const source:RecordedMatrixSource={matrixRevision:row.matrix_revision,venuePlaceId:row.venue_place_id,venuePlaceRevision:row.venue_place_revision,
      matrixProfile:row.matrix_profile,matrixEntries:row.matrix_entries,matrixProvenance:row.matrix_provenance};
    const effective=planningConfigRevision(row.actual_config_revision,source);
    if(recordedMatrixDigest(source)!==row.matrix_digest || row.matrix_digest!==row.stored_matrix_digest || effective!==row.effective_config_revision || effective!==plan.revisions.config){ if (process.env.SEATS_ENV === "local") console.warn("local-ride-check timing-110"); return null; }
    const from=micros(row.reservation_from),to=micros(row.reservation_to),now=micros(row.database_now);
    const departureMicros=micros(row.departure_at),generated=micros(row.generated_at),expires=micros(row.freshness_expires_at);
    const policyFrom=micros(policy.effectiveFrom),policyTo=micros(policy.effectiveTo);
    if(from===null||to===null||now===null||departureMicros===null||generated===null||expires===null||policyFrom===null||policyTo===null
      ||departureMicros%1000n!==0n || route.totalMinutes<0
      ||![row.return_minutes,row.buffer_minutes].every(n=>Number.isFinite(n)&&n>=0)){ if (process.env.SEATS_ENV === "local") console.warn("local-ride-check timing-116"); return null; }
    // Persisted promise JSON has millisecond anchors; unsupported sub-ms
    // departure is unavailable rather than silently rounding an approved fact.
    const departure=Number(departureMicros/1000n);
    const durationMicros=Math.ceil((route.totalMinutes+row.return_minutes+row.buffer_minutes)*60000000);
    if(!Number.isSafeInteger(durationMicros)||durationMicros<0||source.matrixEntries.some(cell=>{
       const generated=micros(cell.result.generated_at),expires=micros(cell.result.freshness_expires_at);
       return generated===null||expires===null||generated>now||now>=expires||generated>=expires;
      }) || from>departureMicros || to<departureMicros+BigInt(durationMicros)
      || generated>now || now>=expires || generated>=expires || policyFrom>now || now>=policyTo){ if (process.env.SEATS_ENV === "local") console.warn("local-ride-check timing-125"); return null; }
    // Return riders board at venue departure; stop offset is their DROP-OFF.
    const pickup=assignment.direction==="outbound"?row.offset_minutes:0;
    const dropoff=assignment.direction==="outbound"?route.totalMinutes:row.offset_minutes;
    const value:NormalizedAssignmentTiming={assignmentId:assignment.assignmentId,stopPosition:position,departureAt:new Date(departure).toISOString(),
      pickupOffsetMinutes:pickup,dropoffOffsetMinutes:dropoff,readyFromAt:new Date(departure+pickup*60000-policy.readyWindowBeforeMs).toISOString(),
      readyUntilAt:new Date(departure+pickup*60000+policy.readyWindowAfterMs).toISOString(),promisedLegEndAt:new Date(departure+dropoff*60000).toISOString(),
      timeZone:row.timezone,factId:row.fact_id,sourceRevision:row.source_revision,matrixRevision:row.matrix_revision,matrixDigest:row.matrix_digest,
      effectiveConfigRevision:effective,policyRevision:policy.revision,policySourceRef:policy.sourceRef,qualification:policy.qualification,projectionRevision:""};
    new Intl.DateTimeFormat("en-US",{timeZone:value.timeZone});
    value.projectionRevision=assignmentTimingDigest({tenantId:plan.tenantId,occurrenceId:plan.occurrenceId,planId,
      personIds:assignment.personIds,driverId:assignment.driverId},value);
    if(!validNormalizedTiming(value)){ if (process.env.SEATS_ENV === "local") console.warn("local-ride-check timing-137"); return null; }
    normalized.push(value);
    observations.push(row.database_now,row.generated_at,...source.matrixEntries.map(cell=>cell.result.generated_at));
    expiries.push(row.freshness_expires_at,...source.matrixEntries.map(cell=>cell.result.freshness_expires_at));
   } catch { { if (process.env.SEATS_ENV === "local") console.warn("local-ride-check timing-141"); return null; } }
  }
  const after=await readPolicy(tx,plan);
  if(!after||canonicalDigest(after)!==canonicalDigest(policy)){ if (process.env.SEATS_ENV === "local") console.warn("local-ride-check timing-144"); return null; }
  // Policy is a promise authority: cover the complete last promised leg and its
  // explicit qualified grace. DATA/provider freshness remains a separate current
  // observation; never clamp promises or extend a source TTL to make it fit.
  const lastPromisedEnd=Math.max(...normalized.map(value=>Date.parse(value.promisedLegEndAt)));
  const policyEnd=micros(policy.effectiveTo),policyStart=micros(policy.effectiveFrom);
  if(policyEnd===null||policyStart===null||normalized.length&&policyEnd<BigInt(lastPromisedEnd)*1000n+BigInt(policy.graceAfterFinalPromisedLegMs)*1000n){ if (process.env.SEATS_ENV === "local") console.warn("local-ride-check timing-150"); return null; }
  const now=await readCurrentDatabaseClockWithQuery(query,observations,tx),finalClock=micros(now);
  if(finalClock===null||finalClock<policyStart
   ||expiries.some(expiry=>{const end=micros(expiry);return end===null||finalClock>=end;})){ if (process.env.SEATS_ENV === "local") console.warn("local-ride-check timing-153"); return null; }
  return normalized;
 };
}
