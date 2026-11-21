/** Complete current route DATA composition from actual selected sources.
 * The real root must bind original-request / exact worker-job purpose and actual
 * same-Tx SQL/RPC transports. No MatchInput/allow DTO or planning defaults. */
import {canonicalDigest} from "../../../../packages/shared/src/digest.ts";
import {observeLocalSyntheticSource,type SyntheticSourceScope,type LocalSyntheticValidityObservation} from "../../../../packages/db/src/local-synthetic-runtime.ts";
import {createTravelMatrix} from "../../../../packages/geo/src/index.ts";
import {buildCandidate} from "../../../../packages/matching/src/candidates.ts";
import type {CurrentRouteInput,CurrentRouteOffer,PartyLeg} from "../../../../packages/matching/src/types.ts";
import type {DriverFacts,Occupant,Vehicle} from "../../../../packages/policy/src/types.ts";
import {validateCurrentCompleteRoutePolicy} from "../../../../packages/domain/dispatch/src/current-publication.ts";
import type {PublicationTx} from "../../../../packages/domain/dispatch/src/publication-sql.ts";
import type {PublishedEligibilitySelection} from "../../../../packages/domain/dispatch/src/current-eligibility-contract.ts";
import {CURRENT_PUBLISHED_SOURCE_SQL,type CurrentPublishedSourceRow,type CurrentPublishedAuthority,type CurrentRouteFacts} from "./current-published-eligibility.ts";
import {createSqlCurrentRouteContext,type CurrentRouteContextOptions,type SelectedPublishedRoute} from "./current-route-context.ts";
import {createSqlCurrentRouteRiders,type CurrentRouteRiderOptions} from "./current-route-riders.ts";
import {createSqlCurrentRouteRelationships,type RouteRelationshipOptions} from "./current-route-relationships.ts";
import {createSqlCurrentRouteRequests,type CurrentRouteRequestOptions} from "./current-route-requests.ts";
import {readCurrentDatabaseClock} from "./current-database-clock.ts";
type DataRow=Readonly<Record<string,unknown>>;
/** Structural subset of D50 selected-leg DATA interface. Runtime must mount
 * its independently accepted parser, including actual RETURN driver endpoint. */
export interface CurrentSupplyRows {base:readonly DataRow[];leg:readonly DataRow[];peopleCore:readonly DataRow[];physicalEquipment:readonly DataRow[];legInventory:readonly DataRow[];personTravel:readonly DataRow[];timing:readonly DataRow[]}
export interface CurrentSupplyKey {tenantId:string;occurrenceId:string;inputVersion:string;offerId:string;driverPersonId:string;vehicleId:string;direction:"outbound"|"return"}
export interface CurrentSupplySourceRevision {kind:string;subjectId:string;revision:string;sourceRef:string;qualification:string;effectiveFrom:string;effectiveTo:string}
export interface CurrentSupplyData {
 readonly key:Readonly<CurrentSupplyKey>;readonly driver:Readonly<DriverFacts>;readonly driverHouseholdId:string;readonly vehicle:Readonly<Vehicle>;readonly rideAlongs:readonly Readonly<Occupant>[];
 readonly origin:{placeId:string;revision:number}|"at_venue";readonly departureBucket:string;
 readonly timing:{leg:"outbound"|"return";from:string;to:string;recordedFact:{factId:string;sourceRevision:number;matrixRevision:string;matrixDigest:string;effectiveConfigRevision:string;departureAt:string};provenance:{kind:"provider_estimate"|"leader_confirmed"|"synthetic_fixture";reference:string;persistenceAllowed:boolean;approachMinutes:number;returnMinutes:number;bufferMinutes:number}};
 readonly sourceRevisions:readonly CurrentSupplySourceRevision[];readonly observedAt:{before:string;after:string};readonly validUntil:string;
}
export interface CurrentRouteCompositionOptions {
 currentAuthority(tx:PublicationTx,selection:PublishedEligibilitySelection):Promise<CurrentPublishedAuthority|null>;
 publicationRows?(tx:PublicationTx,selection:PublishedEligibilitySelection):Promise<readonly CurrentPublishedSourceRow[]>;
 context:Omit<CurrentRouteContextOptions,"currentAuthority">;
 riders:Omit<CurrentRouteRiderOptions,"currentAuthority">;
 relationships:Omit<RouteRelationshipOptions,"currentAuthority">;
 requests:Omit<CurrentRouteRequestOptions,"currentAuthority">;
 /** Both frames must be actual observations of THIS selected source; never
  * pass one frame twice or manufacture a current observed timestamp. */
 supplyRows(tx:PublicationTx,selection:PublishedEligibilitySelection,key:CurrentSupplyKey):Promise<CurrentSupplyRows>;
 parseSupply(key:Readonly<CurrentSupplyKey>,before:Readonly<CurrentSupplyRows>,after:Readonly<CurrentSupplyRows>):CurrentSupplyData|null;
 expectedSupplySources:ReadonlyMap<string,{sourceRef:string;revision:string;qualification:"synthetic-fixture"|"accepted-configuration"}>;
 expectedTimingSources:ReadonlyMap<string,{sourceRef:string;sourceRevision:number}>;
 localSyntheticContext:unknown;syntheticScope:SyntheticSourceScope;
}
const instant=(v:unknown):v is string=>typeof v==="string"&&Number.isFinite(Date.parse(v));
const text=(v:unknown):v is string=>typeof v==="string"&&!!v.trim();
const sameIds=(a:readonly string[],b:readonly string[])=>a.length===b.length&&new Set(a).size===a.length&&canonicalDigest([...a].sort())===canonicalDigest([...b].sort());
function freeze<T>(v:T):T{if(v&&typeof v==="object"&&!Object.isFrozen(v)){Object.values(v).forEach(freeze);Object.freeze(v);}return v;}
export function createSqlCurrentPublishedRouteFacts(options:CurrentRouteCompositionOptions){
 const{currentAuthority,publicationRows,supplyRows,parseSupply,localSyntheticContext}=options;
 const scope=Object.freeze({...options.syntheticScope});
 const expectedSources=new Map([...options.expectedSupplySources].map(([id,v])=>[id,Object.freeze({...v})]));
 const expectedTiming=new Map([...options.expectedTimingSources].map(([id,v])=>[id,Object.freeze({...v})]));
 const readContext=createSqlCurrentRouteContext({...options.context,currentAuthority});
 const readRequests=createSqlCurrentRouteRequests({...options.requests,currentAuthority});
 const readRelationships=createSqlCurrentRouteRelationships({...options.relationships,currentAuthority});
 // Copy mutable catalog maps once, not after a later caller repins configuration.
 const riderOptions={...options.riders,expectedSources:new Map([...options.riders.expectedSources].map(([id,v])=>[id,Object.freeze({...v})]))};
 return async(tx:PublicationTx,submitted:PublishedEligibilitySelection,routeSubmitted:SelectedPublishedRoute):Promise<CurrentRouteFacts|null>=>{
  try{
   const selection=freeze(structuredClone(submitted)),route=freeze(structuredClone(routeSubmitted));
   if(scope.tenantId!==selection.tenantId||!route.legIds.length||new Set(route.legIds).size!==route.legIds.length
    ||!selection.assignments.some(a=>a.routeId===route.routeId&&a.direction===selection.direction))return null;
   const authority=structuredClone(await currentAuthority(tx,selection));
   if(!authority?.actorId||!authority.authorityRevision||!authority.sourceRef||!instant(authority.validUntil)||!["producer-session","worker-lease"].includes(authority.entry)
    ||(authority.entry==="worker-lease"&&(!publicationRows||!options.context.sourceRows||!options.riders.sourceRows||!options.requests.sourceRows||!options.relationships.sourceRows)))return null;
   if((authority.entry==="producer-session"&&selection.sourceOutboxId!==undefined)||(authority.entry==="worker-lease"&&!text(selection.sourceOutboxId)))return null;
   const seals:Readonly<LocalSyntheticValidityObservation>[]=[];
   const qualified=async()=>{const v=await observeLocalSyntheticSource(localSyntheticContext,{query:async(sql)=>({rows:await tx.query(sql)})},scope);if(!v)return false;seals.push(v);return true;};
   if(!await qualified())return null;
   const readPublication=async()=>structuredClone(publicationRows?await publicationRows(tx,selection):await tx.query<CurrentPublishedSourceRow>(CURRENT_PUBLISHED_SOURCE_SQL,[selection.tenantId,selection.occurrenceId,selection.planId,selection.assignments.map(a=>a.assignmentId)]));
   const published=await readPublication(),selected=published.filter(r=>r.route_id===route.routeId),p=selected[0];if(!p)return null;
   const context=await readContext(tx,selection,route);if(!context)return null;
   const key:CurrentSupplyKey={tenantId:selection.tenantId,occurrenceId:selection.occurrenceId,inputVersion:context.key.inputVersion,offerId:context.key.offerId,driverPersonId:context.key.driverPersonId,vehicleId:context.key.vehicleId,direction:context.key.direction};
   const rootValid=(r:CurrentPublishedSourceRow)=>r.route_id===route.routeId&&r.context_tenant===selection.tenantId&&r.context_actor===authority.actorId&&r.isolation==="read committed"
    &&r.driver_person_id===key.driverPersonId&&r.vehicle_id===key.vehicleId&&r.offer_id===key.offerId&&r.direction===key.direction
    &&String(r.input_version)===key.inputVersion&&String(r.occurrence_revision)===selection.occurrenceRevision&&String(r.plan_revision)===selection.planRevision&&r.publication_revision===r.plan_revision
    &&r.occurrence_date===context.occurrenceDate&&canonicalDigest(r.route_leg_members)===canonicalDigest(p.route_leg_members)
    &&r.validated_input_version===r.input_version&&r.validated_progress_version===r.progress_version&&r.status==="scheduled"&&r.route_timing_complete===true
    &&r.policy_revision===context.policyRevision&&r.config_revision===context.configRevision&&r.timing_effective_config_revision===context.configRevision&&r.timing_matrix_digest===context.matrixDigest&&r.timing_matrix_revision===context.matrixSource.matrixRevision
    &&Array.isArray(r.route_leg_ids)&&canonicalDigest(r.route_leg_ids)===canonicalDigest(route.legIds)&&r.route_leg_members&&instant(r.database_now)&&instant(r.freshness_expires_at);
   if(selected.some(r=>!rootValid(r)))return null;
   const firstSupply=structuredClone(await supplyRows(tx,selection,key));
   const secondSupply=structuredClone(await supplyRows(tx,selection,key));
   const supply=parseSupply(key,firstSupply,secondSupply);if(!supply||canonicalDigest(supply.key)!==canonicalDigest(key)||supply.origin==="at_venue")return null;
   const observations=[context.observedAt,...selected.map(r=>r.database_now),supply.observedAt.before,supply.observedAt.after];
   const validity=[authority.validUntil,context.validUntil,supply.validUntil,...selected.map(r=>r.freshness_expires_at)];
   const legs:PartyLeg[]=[],sourceRevisions:string[]=[];
   for(const legId of route.legIds){
    const suffix=":"+key.direction;if(!legId.endsWith(suffix))return null;const requestId=legId.slice(0,-suffix.length),personIds=p.route_leg_members[legId];
    if(!personIds?.length||new Set(personIds).size!==personIds.length)return null;
    const request=await readRequests(tx,selection,{routeId:route.routeId,requestId,direction:key.direction,inputVersion:key.inputVersion,personIds});if(!request)return null;
    const riderSelection=freeze({tenantId:selection.tenantId,occurrenceId:selection.occurrenceId,inputVersion:key.inputVersion,occurrenceRevision:selection.occurrenceRevision,requestId,requestVersion:request.requestVersion,direction:key.direction,personIds:[...personIds]});
    const readRiders=createSqlCurrentRouteRiders({...riderOptions,currentAuthority:async(actual,actualSelection)=>canonicalDigest(actualSelection)===canonicalDigest(riderSelection)?currentAuthority(actual,selection):null});
    const riders=await readRiders(tx,riderSelection);if(!riders||!sameIds(riders.facts.map(f=>f.personId),personIds))return null;
    legs.push({legId,partyId:requestId,requestId,direction:key.direction,members:riders.facts.map(f=>structuredClone(f.occupant)),place:{...request.place},required:request.state==="assigned"||request.state==="unmet",speakerFlag:request.speakerFlag});
    sourceRevisions.push(request.sourceRevision,riders.sourceRevision);observations.push(request.observedAt,riders.observedAt);validity.push(request.validUntil,riders.validUntil);
   }
   const participants=[supply.driver.id,...supply.rideAlongs.map(p=>p.id),...legs.flatMap(l=>l.members.map(p=>p.id))];if(new Set(participants).size!==participants.length)return null;
   const relationships=await readRelationships(tx,selection,{routeId:route.routeId,inputVersion:key.inputVersion,participantIds:participants});if(!relationships)return null;
   observations.push(relationships.observedAt);validity.push(relationships.validUntil);
   const lastSupply=structuredClone(await supplyRows(tx,selection,key)),currentSupply=parseSupply(key,firstSupply,lastSupply);
   const supplyIdentity=(s:CurrentSupplyData)=>{const{observedAt:_clock,...data}=s;return canonicalDigest(data);};
   if(!currentSupply||canonicalDigest(currentSupply.key)!==canonicalDigest(key)||supplyIdentity(currentSupply)!==supplyIdentity(supply))return null;
   const data=currentSupply,timing=data.timing,fact=timing.recordedFact,timingSource=expectedTiming.get(fact.factId);
   if(data.origin==="at_venue"||data.driver.id!==key.driverPersonId||data.vehicle.vehicleId!==key.vehicleId||!text(data.driverHouseholdId)
    ||!timingSource||fact.sourceRevision!==timingSource.sourceRevision||timing.provenance.reference!==timingSource.sourceRef||timing.provenance.kind!=="synthetic_fixture"||timing.provenance.persistenceAllowed!==true
    ||fact.factId!==p.timing_fact_id||fact.sourceRevision!==p.timing_source_revision||fact.matrixRevision!==context.matrixSource.matrixRevision||fact.matrixDigest!==context.matrixDigest||fact.effectiveConfigRevision!==context.configRevision
    ||!instant(fact.departureAt)||Date.parse(fact.departureAt)!==Date.parse(p.departure_at)||Date.parse(fact.departureAt)!==Date.parse(p.normalized_departure_at)
    ||![timing.from,timing.to,data.validUntil,data.observedAt.before,data.observedAt.after].every(instant)
    ||Date.parse(timing.from)!==Date.parse(p.reservation_from)||Date.parse(timing.to)!==Date.parse(p.reservation_to)||timing.leg!==key.direction)return null;
   const supplied=new Set<string>();
   for(const source of data.sourceRevisions){const id=source.kind+"/"+source.subjectId,expected=expectedSources.get(id);
    if(supplied.has(id)||!expected||source.sourceRef!==expected.sourceRef||source.revision!==expected.revision||source.qualification!==expected.qualification||![source.effectiveFrom,source.effectiveTo].every(instant))return null;
    supplied.add(id);validity.push(source.effectiveTo);
   }
   if(!supplied.has("physical_equipment/"+key.vehicleId)||!supplied.has("leg_inventory/"+key.offerId+":"+key.direction)
    ||data.rideAlongs.some(p=>!supplied.has("person_travel/"+p.id)))return null;
   observations.push(data.observedAt.before,data.observedAt.after);validity.push(data.validUntil);
   const freshContext=await readContext(tx,selection,route);if(!freshContext||freshContext.sourceRevision!==context.sourceRevision)return null;
   observations.push(freshContext.observedAt);validity.push(freshContext.validUntil);
   const afterAuthority=structuredClone(await currentAuthority(tx,selection));if(!afterAuthority||canonicalDigest(afterAuthority)!==canonicalDigest(authority)||!await qualified())return null;
   const freshPublished=await readPublication(),freshSelected=freshPublished.filter(r=>r.route_id===route.routeId);
   const rootIdentity=(rs:readonly CurrentPublishedSourceRow[])=>canonicalDigest(rs.map(({database_now:_clock,...row})=>row));
   if(freshSelected.length!==selected.length||freshSelected.some(r=>!rootValid(r))||rootIdentity(freshSelected)!==rootIdentity(selected))return null;
   observations.push(...freshSelected.map(r=>r.database_now),...seals.map(s=>s.observedAt));validity.push(...seals.map(s=>s.validUntil));
   const now=await readCurrentDatabaseClock(tx,observations),validUntil=Math.min(...validity.map(Date.parse));
   if(!now||!Number.isFinite(validUntil)||Date.parse(now)>=validUntil||seals.some(s=>Date.parse(now)<Date.parse(s.validFrom))
    ||data.sourceRevisions.some(s=>Date.parse(now)<Date.parse(s.effectiveFrom)))return null;
   const covers=(from:string,to:string)=>instant(from)&&instant(to)&&Date.parse(from)<=Date.parse(timing.from)&&Date.parse(to)>=Date.parse(timing.to);
   const conditions={directionMatches:legs.every(l=>l.direction===key.direction),withinTimeWindow:null as boolean|null,
    driverAvailable:text(p.driver_commitment_id)&&covers(p.driver_from,p.driver_to),vehicleAvailable:text(p.vehicle_commitment_id)&&covers(p.vehicle_from,p.vehicle_to),
    membershipActive:lastSupply.base[0]?.member_active===true,
    requiredFacts:[{name:"actual_selected_route_party",known:legs.length===route.legIds.length&&legs.every(l=>l.members.length>0&&l.place!==null)},{name:"actual_selected_source_identity",known:supplied.size===data.sourceRevisions.length}]};
   const offer:CurrentRouteOffer={offerId:route.offerId,driver:{...data.driver},vehicle:structuredClone(data.vehicle),rideAlongs:structuredClone(data.rideAlongs),origin:{...data.origin},departureBucket:data.departureBucket,direction:key.direction,householdId:data.driverHouseholdId,conditions};
   const matrix=createTravelMatrix(context.matrixSource.matrixEntries,{provider:"geoapify",profile:context.matrixSource.matrixProfile,now});
   const initial:CurrentRouteInput={inputVersion:key.inputVersion,occurrenceDate:context.occurrenceDate,policy:context.policy,relationships:relationships.relationships,venue:context.venue,detourThresholdMinutes:context.detourThresholdMinutes,legs,offers:[offer],matrix};
   const timed=buildCandidate(initial,offer,legs);
   if(timed.totalMinutes===null||timed.timingQuality!=="exact"||![p.return_minutes,p.buffer_minutes].every(n=>typeof n==="number"&&Number.isFinite(n)&&n>=0)
    ||p.return_minutes!==timing.provenance.returnMinutes||p.buffer_minutes!==timing.provenance.bufferMinutes)return null;
   const withinTimeWindow=Date.parse(fact.departureAt)>=Date.parse(timing.from)&&Date.parse(fact.departureAt)+(timed.totalMinutes+p.return_minutes+p.buffer_minutes)*60000<=Date.parse(timing.to);
   // New objects prevent the matching memo from reusing an unknown-time policy
   // decision. The booleans above derive from actual parsed source/custody facts.
   const finalOffer={...offer,conditions:{...conditions,withinTimeWindow}},input:CurrentRouteInput={...initial,offers:[finalOffer]};
   const hard=validateCurrentCompleteRoutePolicy(input,finalOffer.offerId,route.legIds),candidate=buildCandidate(input,finalOffer,legs);
   if(!hard||hard.overall!=="allow"||candidate.status!=="feasible"||candidate.timingQuality!=="exact")return null;
   const{matrix:_matrix,...values}=input;
   return freeze({input:values,matrixSource:structuredClone(context.matrixSource),configSourceRevision:context.configSourceRevision,policyRevision:context.policyRevision,configRevision:context.configRevision,matrixRevision:context.matrixSource.matrixRevision,matrixDigest:context.matrixDigest,
    relationshipRevision:relationships.sourceRevision,factRevision:canonicalDigest({root:rootIdentity(freshSelected),context:context.sourceRevision,requests:sourceRevisions,supply:data.sourceRevisions,timing:fact}),observedAt:now,validUntil:new Date(validUntil).toISOString()});
  }catch{return null;}
 };
}
