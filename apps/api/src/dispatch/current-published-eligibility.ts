/** Current fact composition, never a stored allow flag. These factories require
 * D45 genuine original-request/worker source purpose and actual route/contact
 * readers; missing dependencies hold. No source is mounted or authority minted. */
import {readCurrentDatabaseClock,currentDatabaseQuery} from "./current-database-clock.ts";
const APPLY=Reflect.apply;
import { canonicalDigest } from "../../../../packages/shared/src/digest.ts";
import {createTravelMatrix} from "../../../../packages/geo/src/index.ts";
import {recordedMatrixDigest,planningConfigRevision,type RecordedMatrixSource} from "../../../../packages/domain/dispatch/src/recorded-matrix-source.ts";
import { buildCandidate } from "../../../../packages/matching/src/candidates.ts";
import type { CurrentRouteInput } from "../../../../packages/matching/src/types.ts";
import { validateCurrentCompleteRoutePolicy } from "../../../../packages/domain/dispatch/src/current-publication.ts";
import type { PublicationTx } from "../../../../packages/domain/dispatch/src/publication-sql.ts";
import type { ReadCurrentPublishedEligibility,PublishedEligibilitySelection,CurrentPublishedEligibilityEvidence,CurrentContactScopeEvidence } from "../../../../packages/domain/dispatch/src/current-eligibility-contract.ts";
export interface CurrentPublishedAuthority {
 entry:"producer-session"|"worker-lease";actorId:string;authorityRevision:string;sourceRef:string;validUntil:string;
}
/** Non-authorizing original-query custody; shares the actual Tx failure bit
 * with API clocks and RPC readers. Never issues a grant or resets history. */
export function currentPublishedQuery(tx:PublicationTx,expected?:PublicationTx["query"]):PublicationTx["query"] {
 return currentDatabaseQuery(tx,expected);
}
export interface CurrentRouteFacts {
 input:Omit<CurrentRouteInput,"matrix">;matrixSource:RecordedMatrixSource;configSourceRevision:string;policyRevision:string;configRevision:string;matrixRevision:string;matrixDigest:string;
 relationshipRevision:string;factRevision:string;observedAt:string;validUntil:string;
}
export interface CurrentPublishedEligibilityDependencies {
 /** Foundation exact source/job RPC for worker; no broad worker table grants or
  * SELECT fallback. Producer may use its actual authorized app transaction. */
 sourceRows?(tx:PublicationTx,selection:PublishedEligibilitySelection):Promise<readonly CurrentPublishedSourceRow[]>;
 /** Actual canonical D45 entry, same Tx and exact selection. Worker validates
  * lease/source/singleton-recipient; producer captures ORIGINAL request. Neither
  * accepts serialized metadata or borrows the other's authority. */
 currentAuthority(tx:PublicationTx,selection:PublishedEligibilitySelection):Promise<CurrentPublishedAuthority|null>;
 /** Actual scoped D48 rider+D50 supply+current matrix/policy/relationship source,
  * including every active party on this route. No fake MatchInput defaults. */
 routeFacts(tx:PublicationTx,selection:PublishedEligibilitySelection,route:{routeId:string;offerId:string;legIds:readonly string[]}):Promise<CurrentRouteFacts|null>;
 /** Actual current source-qualified contact route evidence, canonical guardian/
  * leader/contact/age/block checks; missing or ambiguous source returns null. */
 contactScopes(tx:PublicationTx,selection:PublishedEligibilitySelection):Promise<readonly CurrentContactScopeEvidence[]|null>;
}
export const CURRENT_PUBLISHED_SOURCE_SQL=`SELECT a.assignment_id::text,a.route_id::text,a.request_id::text,a.direction,
 r.offer_id::text,r.driver_person_id::text,r.vehicle_id::text,a.request_version,q.version AS current_request_version,
 a.timing_projection_revision,a.timing_revoked_at::text,a.timing_matrix_revision,a.timing_matrix_digest,a.timing_effective_config_revision,
 a.timing_fact_id::text,a.timing_departure_at::text AS normalized_departure_at,a.timing_source_revision,a.ready_from_at::text,a.ready_until_at::text,a.promised_leg_end_at::text,
 o.input_version,o.progress_version,o.revision AS occurrence_revision,o.local_date::text AS occurrence_date,o.publication_revision,o.status,
 p.plan_revision,pr.input_version AS validated_input_version,pr.progress_version AS validated_progress_version,
 pr.policy_revision,pr.config_revision,
 d.commitment_id::text AS driver_commitment_id,v.commitment_id::text AS vehicle_commitment_id,
 lower(d.during)::text AS driver_from,upper(d.during)::text AS driver_to,
 lower(v.during)::text AS vehicle_from,upper(v.during)::text AS vehicle_to,
 f.departure_at::text,(f.departure_at AT TIME ZONE t.timezone)::date::text AS departure_date,f.reservation_from::text,f.reservation_to::text,f.return_minutes,f.buffer_minutes,
 f.generated_at::text,f.freshness_expires_at::text,f.source_revision AS current_source_revision,
 f.matrix_revision AS current_matrix_revision,f.matrix_digest AS current_matrix_digest,
 (SELECT array_agg(ap.person_id::text ORDER BY ap.person_id) FROM dispatch_assignment_person ap
 WHERE ap.tenant_id=a.tenant_id AND ap.assignment_id=a.assignment_id AND ap.active) AS person_ids,
 (SELECT jsonb_object_agg(aa.request_id::text||':'||aa.direction,
  (SELECT jsonb_agg(ap.person_id::text ORDER BY ap.person_id) FROM dispatch_assignment_person ap
   WHERE ap.tenant_id=aa.tenant_id AND ap.assignment_id=aa.assignment_id AND ap.active))
  FROM dispatch_assignment_leg aa WHERE aa.tenant_id=a.tenant_id AND aa.route_id=a.route_id AND aa.active) AS route_leg_members,
 ARRAY(SELECT aa.request_id::text||':'||aa.direction FROM dispatch_assignment_leg aa
 WHERE aa.tenant_id=a.tenant_id AND aa.route_id=a.route_id AND aa.active ORDER BY aa.stop_position,aa.request_id) AS route_leg_ids,
 (NOT EXISTS(SELECT 1 FROM dispatch_assignment_leg aa WHERE aa.tenant_id=a.tenant_id AND aa.route_id=a.route_id AND aa.active
 AND (aa.stop_position IS NULL OR aa.timing_revoked_at IS NOT NULL OR aa.timing_projection_revision IS NULL))) AS route_timing_complete,
 current_setting('seats.tenant_id',true) AS context_tenant,current_setting('seats.actor_id',true) AS context_actor,
 current_setting('transaction_isolation') AS isolation,clock_timestamp()::text AS database_now
 FROM dispatch_assignment_leg a JOIN dispatch_route r ON r.tenant_id=a.tenant_id AND r.route_id=a.route_id AND r.occurrence_id=a.occurrence_id AND r.direction=a.direction
 JOIN dispatch_plan p ON p.tenant_id=r.tenant_id AND p.plan_id=r.plan_id AND p.occurrence_id=r.occurrence_id
 JOIN dispatch_proposal pr ON pr.tenant_id=p.tenant_id AND pr.occurrence_id=p.occurrence_id AND pr.proposal_id=p.proposal_id
 JOIN occurrence o ON o.tenant_id=a.tenant_id AND o.occurrence_id=a.occurrence_id
 JOIN tenant t ON t.tenant_id=o.tenant_id
 JOIN ride_request q ON q.tenant_id=a.tenant_id AND q.request_id=a.request_id AND q.occurrence_id=a.occurrence_id
 JOIN supply_offer s ON s.tenant_id=r.tenant_id AND s.offer_id=r.offer_id AND s.occurrence_id=r.occurrence_id
 AND s.driver_person_id=r.driver_person_id AND s.vehicle_id=r.vehicle_id AND s.status='confirmed'
 JOIN supply_offer_leg l ON l.tenant_id=s.tenant_id AND l.offer_id=s.offer_id AND l.leg=a.direction
 AND l.driver_commitment_id=r.driver_commitment_id AND l.vehicle_commitment_id=r.vehicle_commitment_id
 JOIN supply_fixture_timing_fact f ON f.tenant_id=l.tenant_id AND f.fact_id=l.timing_fact_id AND f.fact_id=a.timing_fact_id
 AND f.occurrence_id=r.occurrence_id AND f.occurrence_revision=o.revision AND f.driver_person_id=r.driver_person_id
 AND f.vehicle_id=r.vehicle_id AND f.leg=r.direction AND f.source_input_version<=o.input_version
 JOIN resource_commitment d ON d.tenant_id=r.tenant_id AND d.commitment_id=r.driver_commitment_id AND d.resource_kind='driver' AND d.resource_id=r.driver_person_id
 JOIN resource_commitment v ON v.tenant_id=r.tenant_id AND v.commitment_id=r.vehicle_commitment_id AND v.resource_kind='vehicle' AND v.resource_id=r.vehicle_id
 WHERE a.tenant_id=$1::uuid AND a.occurrence_id=$2::uuid AND r.plan_id=$3::uuid AND a.assignment_id=ANY($4::uuid[]) AND a.active
 ORDER BY a.assignment_id`;
export interface CurrentPublishedSourceRow extends Record<string,unknown>{
 assignment_id:string;route_id:string;request_id:string;direction:"outbound"|"return";offer_id:string;driver_person_id:string;vehicle_id:string;request_version:number;current_request_version:number;
 timing_projection_revision:string;timing_revoked_at:string|null;timing_matrix_revision:string;timing_matrix_digest:string;timing_effective_config_revision:string;
 timing_fact_id:string;normalized_departure_at:string;timing_source_revision:number;ready_from_at:string;ready_until_at:string;promised_leg_end_at:string;
 input_version:number;progress_version:number;occurrence_revision:number;occurrence_date:string;publication_revision:number;status:string;plan_revision:number;validated_input_version:number;validated_progress_version:number;
 policy_revision:string;config_revision:string;driver_commitment_id:string;vehicle_commitment_id:string;driver_from:string;driver_to:string;vehicle_from:string;vehicle_to:string;
 departure_at:string;departure_date:string;reservation_from:string;reservation_to:string;return_minutes:number;buffer_minutes:number;generated_at:string;freshness_expires_at:string;current_source_revision:number;
 current_matrix_revision:string;current_matrix_digest:string;person_ids:string[];route_leg_ids:string[];route_leg_members:Record<string,string[]>;route_timing_complete:boolean;context_tenant:string;context_actor:string;isolation:string;database_now:string;
}
type Row=CurrentPublishedSourceRow;
const sameIds=(a:readonly string[],b:readonly string[])=>JSON.stringify([...a].sort())===JSON.stringify([...b].sort());
const instant=(v:unknown):v is string=>typeof v==="string"&&Number.isFinite(Date.parse(v));
const natural=(v:unknown):v is number=>typeof v==="number"&&Number.isSafeInteger(v)&&v>=0;
function freeze<T>(value:T):T{if(value&&typeof value==="object"&&!Object.isFrozen(value)){for(const child of Object.values(value))freeze(child);Object.freeze(value);}return value;}
function factory(entry:CurrentPublishedAuthority["entry"],deps:CurrentPublishedEligibilityDependencies):ReadCurrentPublishedEligibility{
 const {currentAuthority,routeFacts,contactScopes,sourceRows}=deps;
 return async(tx,submitted)=>{
  const selection=freeze(structuredClone(submitted));
  if(!["driver","requester"].includes(selection.recipientAudience)||!["outbound","return"].includes(selection.direction)
   ||selection.aboutPersonIds.some(id=>!selection.assignments.some(a=>a.personIds.includes(id)))
   ||(selection.recipientAudience==="driver"&&selection.assignments.some(a=>a.driverId!==selection.recipientPersonId))
   ||!selection.assignments.length || !selection.aboutPersonIds.length || !sameIds(selection.aboutPersonIds,selection.displayedSubjectIds)
   || new Set(selection.aboutPersonIds).size!==selection.aboutPersonIds.length || new Set(selection.assignments.map(a=>a.assignmentId)).size!==selection.assignments.length
   || (entry==="worker-lease"?!selection.sourceOutboxId:selection.sourceOutboxId!==undefined)
   || (entry==="worker-lease"&&typeof sourceRows!=="function")
   || typeof currentAuthority!=="function"||typeof routeFacts!=="function"||typeof contactScopes!=="function")return null;
  const originalQuery=currentPublishedQuery(tx);
  const intact=()=>{currentPublishedQuery(tx,originalQuery);};
  const purpose=async()=>{intact();const value=await currentAuthority(tx,selection);intact();const p=structuredClone(value);return p&&p.entry===entry&&p.actorId&&p.authorityRevision&&p.sourceRef&&instant(p.validUntil)?p:null;};
  const authority=await purpose();if(!authority)return null;
  const read=async()=>{intact();const value=sourceRows?await sourceRows(tx,selection):await APPLY(originalQuery,tx,[CURRENT_PUBLISHED_SOURCE_SQL,
   [selection.tenantId,selection.occurrenceId,selection.planId,selection.assignments.map(a=>a.assignmentId)]]);intact();return structuredClone(value) as readonly Row[];};
  const rows=await read();if(rows.length!==selection.assignments.length)return null;
  const factsByRoute=new Map<string,CurrentRouteFacts>();
  const assignmentEvidence:CurrentPublishedEligibilityEvidence["assignmentEvidence"][number][]=[];
  for(const row of rows){
   const expected=selection.assignments.find(a=>a.assignmentId===row.assignment_id);
   if(!expected||row.context_tenant!==selection.tenantId||row.context_actor!==authority.actorId||row.isolation!=="read committed"
    ||row.route_id!==expected.routeId||row.request_id!==expected.requestId||row.direction!==expected.direction||row.direction!==selection.direction
    ||row.driver_person_id!==expected.driverId||!Array.isArray(row.person_ids)||!sameIds(row.person_ids,expected.personIds)
    ||!natural(row.input_version)||!natural(row.progress_version)||row.input_version!==row.validated_input_version||row.progress_version!==row.validated_progress_version
    ||String(row.occurrence_revision)!==selection.occurrenceRevision||String(row.plan_revision)!==selection.planRevision||row.publication_revision!==row.plan_revision||row.status!=="scheduled"
    ||row.request_version!==row.current_request_version||!natural(row.request_version)||row.request_version<1||row.route_timing_complete!==true
    ||row.timing_revoked_at!==null||!/^([0-9a-f]{64})$/.test(row.timing_projection_revision)||row.timing_projection_revision!==expected.timingProjectionRevision||row.timing_source_revision!==row.current_source_revision
    ||!instant(row.normalized_departure_at)||Date.parse(row.normalized_departure_at)!==Date.parse(row.departure_at)||row.departure_date!==row.occurrence_date
    ||row.timing_matrix_revision!==row.current_matrix_revision||row.timing_matrix_digest!==row.current_matrix_digest||row.timing_effective_config_revision!==row.config_revision
    ||![row.database_now,row.generated_at,row.freshness_expires_at,row.departure_at,row.reservation_from,row.reservation_to,row.driver_from,row.driver_to,row.vehicle_from,row.vehicle_to].every(instant)
    ||Date.parse(row.generated_at)>Date.parse(row.database_now)||Date.parse(row.database_now)>=Date.parse(row.freshness_expires_at)
    ||Date.parse(row.driver_from)>Date.parse(row.reservation_from)||Date.parse(row.vehicle_from)>Date.parse(row.reservation_from)
    ||Date.parse(row.driver_to)<Date.parse(row.reservation_to)||Date.parse(row.vehicle_to)<Date.parse(row.reservation_to))return null;
   let current=factsByRoute.get(row.route_id);
   if(!current){
    intact();
    const actual=await routeFacts(tx,selection,{routeId:row.route_id,offerId:`${row.offer_id}:${row.direction}`,legIds:[...row.route_leg_ids]});
    intact();
    if(!actual)return null;
    current=structuredClone(actual);
    factsByRoute.set(row.route_id,current);
    if(current.input.occurrenceDate!==row.occurrence_date||current.input.inputVersion!==String(row.input_version)||current.policyRevision!==row.policy_revision||current.configRevision!==row.config_revision
     ||current.matrixRevision!==row.timing_matrix_revision||current.matrixDigest!==row.timing_matrix_digest||!current.factRevision||!current.relationshipRevision
     ||current.input.policy?.digest!==current.policyRevision||recordedMatrixDigest(current.matrixSource)!==current.matrixDigest
     ||current.matrixSource.matrixRevision!==current.matrixRevision||planningConfigRevision(current.configSourceRevision,current.matrixSource)!==current.configRevision
     ||!instant(current.observedAt)||!instant(current.validUntil)||Date.parse(current.observedAt)<Date.parse(row.database_now)||Date.parse(current.validUntil)<=Date.parse(current.observedAt)
     ||current.input.offers.length!==1||current.input.offers[0]!.offerId!==`${row.offer_id}:${row.direction}`
     ||current.input.offers[0]!.driver.id!==row.driver_person_id||current.input.offers[0]!.vehicle.vehicleId!==row.vehicle_id||current.input.offers[0]!.direction!==row.direction
     ||!Array.isArray(row.route_leg_ids)||!row.route_leg_members||!sameIds(current.input.legs.map(l=>l.legId),row.route_leg_ids)
     ||current.input.legs.some(l=>!Array.isArray(row.route_leg_members[l.legId])||!l.members.length||!sameIds(l.members.map(p=>p.id),row.route_leg_members[l.legId]!)))return null;
    const offer=current.input.offers[0]!,ordered=row.route_leg_ids.map(id=>current!.input.legs.find(l=>l.legId===id)!);
    if(current.matrixSource.matrixEntries.some(c=>Date.parse(c.result.generated_at)>Date.parse(current!.observedAt)))return null;
    const input:CurrentRouteInput={...current.input,matrix:createTravelMatrix(current.matrixSource.matrixEntries,{provider:"geoapify",profile:current.matrixSource.matrixProfile,now:new Date(current.observedAt).toISOString()})};
    const policy=validateCurrentCompleteRoutePolicy(input,offer.offerId,row.route_leg_ids),route=buildCandidate(input,offer,ordered);
    if(!policy||policy.overall!=="allow"||route.status!=="feasible"||route.timingQuality!=="exact"||route.totalMinutes===null
     ||![row.return_minutes,row.buffer_minutes].every(n=>typeof n==="number"&&Number.isFinite(n)&&n>=0)
     ||Date.parse(row.reservation_to)<Date.parse(row.departure_at)+(route.totalMinutes+row.return_minutes+row.buffer_minutes)*60000)return null;
   }
   assignmentEvidence.push({assignmentId:row.assignment_id,routeId:row.route_id,driverId:row.driver_person_id,direction:row.direction,
    factRevision:current.factRevision,relationshipRevision:current.relationshipRevision,
    custodyRevision:canonicalDigest({driver:row.driver_commitment_id,from:row.driver_from,to:row.driver_to,vehicle:row.vehicle_commitment_id,vehicleFrom:row.vehicle_from,vehicleTo:row.vehicle_to}),
    timingProjectionRevision:row.timing_projection_revision});
  }
  intact();const currentScopes=await contactScopes(tx,selection);intact();const scopes=structuredClone(currentScopes);if(!scopes)return null;
  const triples=selection.assignments.flatMap(a=>a.personIds.filter(id=>selection.aboutPersonIds.includes(id)).map(id=>`${a.assignmentId}/${id}/${a.driverId}`));
  if(scopes.length!==triples.length||new Set(triples).size!==triples.length||scopes.some(s=>!triples.includes(`${s.assignmentId}/${s.subjectPersonId}/${s.driverPersonId}`)))return null;
  for(const assignment of selection.assignments)for(const subject of assignment.personIds.filter(id=>selection.aboutPersonIds.includes(id))){
   const found=scopes.filter(s=>s.assignmentId===assignment.assignmentId&&s.subjectPersonId===subject&&s.driverPersonId===assignment.driverId);
   if(found.length!==1)return null;const s=found[0]!;
   if(!["direct","guardian","leader"].includes(s.routeKind)||!s.contactOwnerPersonId||!s.contactId||!s.contactRevision||!s.authorityRevision||!s.sourceRef||!s.sourceRevision||s.revokedAt!==null
    ||!instant(s.effectiveFrom)||!instant(s.effectiveTo)||Date.parse(s.effectiveFrom)>Date.parse(rows[0]!.database_now)||Date.parse(s.effectiveTo)<=Date.parse(rows[0]!.database_now))return null;
  }
  const fresh=await read();const identity=(r:Row)=>{const{database_now:_clock,...fields}=r;return canonicalDigest(fields);};
  if(fresh.length!==rows.length||fresh.some((r,i)=>identity(r)!==identity(rows[i]!)||!instant(r.database_now)
   ||Date.parse(r.database_now)<Date.parse(rows[i]!.database_now)||Date.parse(r.database_now)>=Date.parse(r.freshness_expires_at)))return null;
  const afterAuthority=await purpose();if(!afterAuthority||canonicalDigest(afterAuthority)!==canonicalDigest(authority))return null;
  const commonNow=await readCurrentDatabaseClock(tx,[...rows,...fresh].map(r=>r.database_now).concat([...factsByRoute.values()].map(f=>f.observedAt)));
  intact();
  if(!commonNow||Date.parse(commonNow)>=Date.parse(authority.validUntil))return null;
  const last=fresh[0]!;
  if(fresh.some(r=>Date.parse(commonNow)>=Date.parse(r.freshness_expires_at)))return null;
  // Reconstruct the actual recorded matrix at FINAL database time, never reuse
  // an opaque lookup closure or a freshness decision made before awaited work.
  for(const[routeId,fact]of factsByRoute){
   const row=fresh.find(r=>r.route_id===routeId)!;
   const input:CurrentRouteInput={...fact.input,matrix:createTravelMatrix(fact.matrixSource.matrixEntries,{provider:"geoapify",profile:fact.matrixSource.matrixProfile,now:commonNow})};
   const offer=input.offers[0]!,ordered=row.route_leg_ids.map(id=>input.legs.find(l=>l.legId===id)!);
   const route=buildCandidate(input,offer,ordered);
   if(route.status!=="feasible"||route.timingQuality!=="exact")return null;
  }
  if(scopes.some(s=>Date.parse(s.effectiveTo)<=Date.parse(commonNow))
   ||[...factsByRoute.values()].some(f=>Date.parse(f.validUntil)<=Date.parse(commonNow)))return null;
  return freeze({kind:"current_published_source_evidence",entry,selectionDigest:canonicalDigest(selection),authorityRevision:authority.authorityRevision,
   authoritySourceRef:authority.sourceRef,tenantId:selection.tenantId,occurrenceId:selection.occurrenceId,occurrenceRevision:selection.occurrenceRevision,
   planId:selection.planId,planRevision:selection.planRevision,inputVersion:String(last.input_version),progressVersion:String(last.progress_version),
   policyRevision:last.policy_revision,configRevision:last.config_revision,matrixRevision:last.timing_matrix_revision,matrixDigest:last.timing_matrix_digest,
   assignmentEvidence,contactScopes:scopes,observedAt:commonNow});
 };
}
export function createSqlProducerPublishedEligibility(deps:CurrentPublishedEligibilityDependencies):ReadCurrentPublishedEligibility{return factory("producer-session",deps);}
export function createSqlWorkerPublishedEligibility(deps:CurrentPublishedEligibilityDependencies):ReadCurrentPublishedEligibility{return factory("worker-lease",deps);}
