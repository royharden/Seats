/** Actual selected published-route configuration, not a MatchInput/allow DTO.
 * Worker transport is a dedicated same-job RPC; source labels grant nothing. */
import {canonicalDigest} from "../../../../packages/shared/src/digest.ts";
import {policyDigest,POLICY_V2} from "../../../../packages/policy/src/version.ts";
import type {AcceptedPolicy} from "../../../../packages/policy/src/types.ts";
import {assertIsoDate} from "../../../../packages/domain/people/src/dates.ts";
import {recordedMatrixDigest,planningConfigRevision,type RecordedMatrixSource} from "../../../../packages/domain/dispatch/src/recorded-matrix-source.ts";
import {observeLocalSyntheticSource,type SyntheticSourceScope,type LocalSyntheticValidityObservation} from "../../../../packages/db/src/local-synthetic-runtime.ts";
import type {PublicationTx} from "../../../../packages/domain/dispatch/src/publication-sql.ts";
import type {PublishedEligibilitySelection} from "../../../../packages/domain/dispatch/src/current-eligibility-contract.ts";
import type {CurrentPublishedAuthority} from "./current-published-eligibility.ts";
import {readCurrentDatabaseClock} from "./current-database-clock.ts";
export interface SelectedPublishedRoute {routeId:string;offerId:string;legIds:readonly string[]}
export interface CurrentRouteContextRow extends Record<string,unknown>{
 tenant_id:string;occurrence_id:string;route_id:string;offer_id:string;driver_person_id:string;vehicle_id:string;direction:string;plan_id:string;plan_revision:number;
 publication_revision:number;occurrence_revision:number;input_version:number;source_input_version:number;occurrence_date:string;status:string;timezone:string;
 policy_digest:string;policy_content:AcceptedPolicy["content"];accepted_by:string;accepted_at:string;acceptance_authority_ref:string;config_authority_ref:string;config_revision:string;
 venue_place_id:string;venue_place_revision:number;detour_threshold_minutes:number;matrix_revision:string;matrix_digest:string;matrix_authority_ref:string;matrix_profile:string;
 matrix_entries:RecordedMatrixSource["matrixEntries"];matrix_provenance:RecordedMatrixSource["matrixProvenance"];route_leg_ids:string[];
 context_tenant:string;context_actor:string;isolation:string;database_now:string;
}
export const CURRENT_ROUTE_CONTEXT_SQL=`SELECT o.tenant_id::text,o.occurrence_id::text,r.route_id::text,r.offer_id::text,r.driver_person_id::text,r.vehicle_id::text,r.direction,
 p.plan_id::text,p.plan_revision,o.publication_revision,o.revision AS occurrence_revision,o.input_version,c.source_input_version,o.local_date::text AS occurrence_date,o.status,t.timezone,
 a.policy_digest,a.policy_content,a.accepted_by::text,a.accepted_at::text,a.acceptance_authority_ref,c.config_authority_ref,c.config_revision,
 m.venue_place_id,m.venue_place_revision,c.detour_threshold_minutes,m.matrix_revision,m.matrix_digest,m.source_authority_ref AS matrix_authority_ref,m.matrix_profile,m.matrix_entries,m.matrix_provenance,
 ARRAY(SELECT aa.request_id::text||':'||aa.direction FROM dispatch_assignment_leg aa WHERE aa.tenant_id=r.tenant_id AND aa.route_id=r.route_id AND aa.active ORDER BY aa.stop_position,aa.request_id) AS route_leg_ids,
 current_setting('seats.tenant_id',true) AS context_tenant,current_setting('seats.actor_id',true) AS context_actor,current_setting('transaction_isolation') AS isolation,clock_timestamp()::text AS database_now
 FROM dispatch_route r JOIN occurrence o ON o.tenant_id=r.tenant_id AND o.occurrence_id=r.occurrence_id
 JOIN tenant t ON t.tenant_id=o.tenant_id
 JOIN dispatch_plan p ON p.tenant_id=r.tenant_id AND p.occurrence_id=r.occurrence_id AND p.plan_id=r.plan_id AND p.plan_revision=o.publication_revision
 JOIN dispatch_planning_context c ON c.tenant_id=o.tenant_id AND c.occurrence_id=o.occurrence_id
 JOIN dispatch_policy_acceptance a ON a.tenant_id=c.tenant_id AND a.policy_digest=c.policy_digest
 JOIN dispatch_recorded_matrix m ON m.tenant_id=c.tenant_id AND m.matrix_revision=c.matrix_revision
 WHERE r.tenant_id=$1::uuid AND r.occurrence_id=$2::uuid AND r.plan_id=$3::uuid AND r.route_id=$4::uuid`;
export interface CurrentRouteContextOptions {
 currentAuthority(tx:PublicationTx,selection:PublishedEligibilitySelection):Promise<CurrentPublishedAuthority|null>;
 sourceRows?(tx:PublicationTx,selection:PublishedEligibilitySelection,route:SelectedPublishedRoute):Promise<readonly CurrentRouteContextRow[]>;
 qualification:"synthetic-fixture"|"accepted-configuration";localSyntheticContext?:unknown;syntheticScope?:SyntheticSourceScope;
}
export interface CurrentRouteContext {
 key:{tenantId:string;occurrenceId:string;inputVersion:string;offerId:string;driverPersonId:string;vehicleId:string;direction:"outbound"|"return"};
 occurrenceDate:string;timezone:string;legIds:readonly string[];policy:AcceptedPolicy;policyRevision:string;configSourceRevision:string;configRevision:string;
 venue:{placeId:string;revision:number};detourThresholdMinutes:number;matrixSource:RecordedMatrixSource;matrixDigest:string;observedAt:string;validUntil:string;sourceRevision:string;
}
const instant=(v:unknown):v is string=>typeof v==="string"&&Number.isFinite(Date.parse(v));
const natural=(v:unknown):v is number=>typeof v==="number"&&Number.isSafeInteger(v)&&v>=0;
const text=(v:unknown):v is string=>typeof v==="string"&&!!v.trim();
function freeze<T>(v:T):T{if(v&&typeof v==="object"&&!Object.isFrozen(v)){Object.values(v).forEach(freeze);Object.freeze(v);}return v;}
export function createSqlCurrentRouteContext(options:CurrentRouteContextOptions){
 const{currentAuthority,sourceRows,qualification,localSyntheticContext}=options,syntheticScope=options.syntheticScope?Object.freeze({...options.syntheticScope}):undefined;
 return async(tx:PublicationTx,submitted:PublishedEligibilitySelection,routeSubmitted:SelectedPublishedRoute):Promise<CurrentRouteContext|null>=>{
  try{
  const selection=freeze(structuredClone(submitted)),route=freeze(structuredClone(routeSubmitted));
  if(!route.legIds.length||new Set(route.legIds).size!==route.legIds.length||!text(route.routeId)||!text(route.offerId))return null;
  const authority=structuredClone(await currentAuthority(tx,selection));
  if(!authority||!text(authority.actorId)||!text(authority.authorityRevision)||!text(authority.sourceRef)||!instant(authority.validUntil)
   ||!["producer-session","worker-lease"].includes(authority.entry)||(authority.entry==="worker-lease"&&!sourceRows))return null;
  const seals:Readonly<LocalSyntheticValidityObservation>[]=[];
  const qualified=async()=>{
   if(qualification==="accepted-configuration")return true;
   if(qualification!=="synthetic-fixture"||!syntheticScope||syntheticScope.tenantId!==selection.tenantId)return false;
   const v=await observeLocalSyntheticSource(localSyntheticContext,{query:async(sql)=>({rows:await tx.query(sql)})},syntheticScope);
   if(!v)return false;seals.push(v);return true;
  };
  if(!await qualified())return null;
  const read=async()=>structuredClone(sourceRows?await sourceRows(tx,selection,route):await tx.query<CurrentRouteContextRow>(CURRENT_ROUTE_CONTEXT_SQL,[selection.tenantId,selection.occurrenceId,selection.planId,route.routeId]));
  const rows=await read(),r=rows[0];if(rows.length!==1||!r)return null;
  if(r.tenant_id!==selection.tenantId||r.occurrence_id!==selection.occurrenceId||r.route_id!==route.routeId||r.plan_id!==selection.planId
   ||r.context_tenant!==selection.tenantId||r.context_actor!==authority.actorId||r.isolation!=="read committed"
   ||String(r.occurrence_revision)!==selection.occurrenceRevision||String(r.plan_revision)!==selection.planRevision||r.publication_revision!==r.plan_revision
   ||r.status!=="scheduled"||r.direction!==selection.direction||`${r.offer_id}:${r.direction}`!==route.offerId||!text(r.driver_person_id)||!text(r.vehicle_id)
   ||!natural(r.input_version)||!natural(r.source_input_version)||r.source_input_version>r.input_version||!Array.isArray(r.route_leg_ids)||canonicalDigest(r.route_leg_ids)!==canonicalDigest(route.legIds)
   ||![r.accepted_at,r.database_now].every(instant)||Date.parse(r.accepted_at)>Date.parse(r.database_now)
   ||![r.accepted_by,r.acceptance_authority_ref,r.config_authority_ref,r.config_revision,r.matrix_authority_ref,r.matrix_profile,r.venue_place_id].every(text)
   ||!natural(r.venue_place_revision)||!Number.isFinite(r.detour_threshold_minutes)||r.detour_threshold_minutes<=0
   ||r.policy_digest!==policyDigest(POLICY_V2)||policyDigest(r.policy_content)!==r.policy_digest||!Array.isArray(r.matrix_entries)||!r.matrix_entries.length
   ||r.matrix_provenance!==(qualification==="synthetic-fixture"?"synthetic_external_estimate":"provider_record"))return null;
  try{assertIsoDate(r.occurrence_date);new Intl.DateTimeFormat("en",{timeZone:r.timezone}).format(new Date(r.database_now));}catch{return null;}
  const matrixSource:RecordedMatrixSource={matrixRevision:r.matrix_revision,venuePlaceId:r.venue_place_id,venuePlaceRevision:r.venue_place_revision,matrixProfile:r.matrix_profile,matrixEntries:r.matrix_entries,matrixProvenance:r.matrix_provenance};
  if(recordedMatrixDigest(matrixSource)!==r.matrix_digest||r.matrix_entries.some(c=>!c?.result||c.result.provider!=="geoapify"||c.result.persistence_allowed!==true
   ||![c.result.storage_policy_id,c.result.product_version,c.result.attribution].every(text)||![c.result.generated_at,c.result.freshness_expires_at].every(instant)
   ||Date.parse(c.result.generated_at)>Date.parse(r.database_now)||Date.parse(c.result.freshness_expires_at)<=Date.parse(r.database_now)))return null;
  const after=structuredClone(await currentAuthority(tx,selection));if(!after||canonicalDigest(after)!==canonicalDigest(authority)||!await qualified())return null;
  const fresh=await read(),f=fresh[0];const identity=(v:CurrentRouteContextRow)=>{const{database_now:_clock,...data}=v;return canonicalDigest(data);};
  if(fresh.length!==1||!f||identity(f)!==identity(r)||!instant(f.database_now))return null;
  const now=await readCurrentDatabaseClock(tx,[r.database_now,f.database_now,...seals.map(v=>v.observedAt)]);
  const validUntil=Math.min(Date.parse(authority.validUntil),...r.matrix_entries.map(c=>Date.parse(c.result.freshness_expires_at)),...seals.map(v=>Date.parse(v.validUntil)));
  if(!now||!Number.isFinite(validUntil)||Date.parse(now)>=validUntil||seals.some(v=>Date.parse(now)<Date.parse(v.validFrom)))return null;
  return freeze({key:{tenantId:r.tenant_id,occurrenceId:r.occurrence_id,inputVersion:String(r.input_version),offerId:r.offer_id,driverPersonId:r.driver_person_id,vehicleId:r.vehicle_id,direction:selection.direction},
   occurrenceDate:r.occurrence_date,timezone:r.timezone,legIds:r.route_leg_ids,policy:{content:r.policy_content,digest:r.policy_digest,acceptance:{actor:r.accepted_by,acceptedAt:new Date(r.accepted_at).toISOString()}},
   policyRevision:r.policy_digest,configSourceRevision:r.config_revision,configRevision:planningConfigRevision(r.config_revision,matrixSource),venue:{placeId:r.venue_place_id,revision:r.venue_place_revision},
   detourThresholdMinutes:r.detour_threshold_minutes,matrixSource,matrixDigest:r.matrix_digest,observedAt:now,validUntil:new Date(validUntil).toISOString(),sourceRevision:identity(r)});
  }catch{return null;}
 };
}
