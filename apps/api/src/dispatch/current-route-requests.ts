/** Actual selected published request source composition. D47 owns the pure
 * DATA decoders; this structural subset is a declared provisional consumer seam,
 * not a duplicate decoder or a capability. Original purpose/RPC stays D45-owned. */
import {canonicalDigest} from "../../../../packages/shared/src/digest.ts";
import {observeLocalSyntheticSource,type SyntheticSourceScope,type LocalSyntheticValidityObservation} from "../../../../packages/db/src/local-synthetic-runtime.ts";
import type {PublicationTx} from "../../../../packages/domain/dispatch/src/publication-sql.ts";
import type {PublishedEligibilitySelection} from "../../../../packages/domain/dispatch/src/current-eligibility-contract.ts";
import type {CurrentPublishedAuthority} from "./current-published-eligibility.ts";
import {readCurrentDatabaseClock} from "./current-database-clock.ts";
import {SELECTED_PUBLISHED_REQUEST_SQL,SELECTED_REQUEST_OPERATION_SQL,SELECTED_BOOKED_PLACE_SQL,type SelectedPublishedRequestKey,type SelectedPublishedRequestRows} from "./current-route-request-sql.ts";
export interface CurrentRequestDataScope {
 tenantId:string;occurrenceId:string;occurrenceRevision:number;requestId:string;requestVersion:number;direction:"outbound"|"return";pickupSnapshotId:string;riderIds:readonly string[];
}
interface BookedData {tenantId:string;snapshotId:string;personId:string;addressLine:string;source:"profile"|"entered";sourceRevision:number|null}
interface SourceBounds {effectiveFrom:string;effectiveTo:string;observedAt:string}
/** Structural subset of exact D47 candidate020. Implement with its REAL
 * createSelectedRequestDataParser, never a label-only/fixed point callback. */
export interface CurrentRequestDataParser {
 booked(rows:readonly unknown[],scope:CurrentRequestDataScope):{requestId:string;requestVersion:number;direction:"outbound"|"return";state:"assigned"|"unmet";riderIds:readonly string[];booked:BookedData;snapshotDigest:string}|null;
 operation(rows:readonly unknown[],scope:CurrentRequestDataScope):{requestId:string;requestVersion:number;revision:string;sourceRef:string;qualification:"synthetic-fixture"|"accepted-configuration";speakerFlag:boolean;bounds:SourceBounds}|null;
 place(rows:readonly unknown[],booked:BookedData):{place:{placeId:string;revision:number};snapshotDigest:string;revision:string;sourceRef:string;qualification:"synthetic-fixture"|"accepted-configuration";bounds:SourceBounds;provider:{generatedAt:string;freshnessExpiresAt:string}}|null;
}
export interface CurrentRouteRequestOptions {
 currentAuthority(tx:PublicationTx,selection:PublishedEligibilitySelection):Promise<CurrentPublishedAuthority|null>;
 sourceRows?(tx:PublicationTx,selection:PublishedEligibilitySelection,key:SelectedPublishedRequestKey):Promise<SelectedPublishedRequestRows>;
 parsers:ReadonlyMap<string,CurrentRequestDataParser>;
 qualification:"synthetic-fixture"|"accepted-configuration";localSyntheticContext?:unknown;syntheticScope?:SyntheticSourceScope;
}
export interface CurrentRouteRequestFacts {
 requestId:string;requestVersion:number;direction:"outbound"|"return";state:"assigned"|"unmet";personIds:readonly string[];place:{placeId:string;revision:number};speakerFlag:boolean;
 sourceRevision:string;observedAt:string;validUntil:string;
}
const instant=(v:unknown):v is string=>typeof v==="string"&&Number.isFinite(Date.parse(v));
const positive=(v:unknown):v is number=>typeof v==="number"&&Number.isSafeInteger(v)&&v>0;
const text=(v:unknown):v is string=>typeof v==="string"&&!!v.trim();
const sameIds=(a:unknown,b:readonly string[])=>Array.isArray(a)&&a.every(text)&&a.length===b.length&&new Set(a).size===a.length&&canonicalDigest([...a].sort())===canonicalDigest([...b].sort());
function freeze<T>(v:T):T{if(v&&typeof v==="object"&&!Object.isFrozen(v)){Object.values(v).forEach(freeze);Object.freeze(v);}return v;}
export function createSqlCurrentRouteRequests(options:CurrentRouteRequestOptions){
 const{currentAuthority,sourceRows,qualification,localSyntheticContext}=options,syntheticScope=options.syntheticScope?Object.freeze({...options.syntheticScope}):undefined;
 const parsers=new Map([...options.parsers].map(([id,v])=>[id,Object.freeze({...v})]));
 return async(tx:PublicationTx,submitted:PublishedEligibilitySelection,keySubmitted:SelectedPublishedRequestKey):Promise<CurrentRouteRequestFacts|null>=>{
  try{
   const selection=freeze(structuredClone(submitted)),key=freeze(structuredClone(keySubmitted)),parser=parsers.get(key.requestId);
   if(!selection.assignments.some(a=>a.routeId===key.routeId&&a.direction===key.direction))return null;
   if(!parser||!key.personIds.length||new Set(key.personIds).size!==key.personIds.length||key.direction!==selection.direction)return null;
   const authority=structuredClone(await currentAuthority(tx,selection));
   if(!authority?.actorId||!authority.authorityRevision||!authority.sourceRef||!instant(authority.validUntil)||!["producer-session","worker-lease"].includes(authority.entry)||(authority.entry==="worker-lease"&&!sourceRows))return null;
   const seals:Readonly<LocalSyntheticValidityObservation>[]=[];
   const qualified=async()=>{
    if(qualification==="accepted-configuration")return true;
    if(qualification!=="synthetic-fixture"||!syntheticScope||syntheticScope.tenantId!==selection.tenantId)return false;
    const value=await observeLocalSyntheticSource(localSyntheticContext,{query:async(sql)=>({rows:await tx.query(sql)})},syntheticScope);
    if(!value)return false;seals.push(value);return true;
   };
   if(!await qualified())return null;
   const scopeFrom=(rows:readonly Readonly<Record<string,unknown>>[]):CurrentRequestDataScope|null=>{
    const b=rows[0];
    if(rows.length!==1||!b||b.tenant_id!==selection.tenantId||b.occurrence_id!==selection.occurrenceId||b.route_id!==key.routeId||b.plan_id!==selection.planId
     ||String(b.plan_revision)!==selection.planRevision||b.plan_revision!==b.publication_revision||String(b.current_occurrence_revision)!==selection.occurrenceRevision
     ||String(b.occurrence_revision)!==selection.occurrenceRevision||String(b.input_version)!==key.inputVersion||b.context_tenant!==selection.tenantId||b.context_actor!==authority.actorId||b.isolation!=="read committed"
     ||b.request_id!==key.requestId||b.direction!==key.direction||!positive(b.request_version)||b.request_version!==b.assignment_request_version
     ||!sameIds(b.rider_ids,key.personIds)||!sameIds(b.assignment_person_ids,key.personIds)||!text(b.pickup_snapshot_id)||!instant(b.database_now))return null;
    return{tenantId:selection.tenantId,occurrenceId:selection.occurrenceId,occurrenceRevision:Number(selection.occurrenceRevision),requestId:key.requestId,requestVersion:b.request_version,direction:key.direction,pickupSnapshotId:b.pickup_snapshot_id,riderIds:[...key.personIds]};
   };
   const read=async():Promise<SelectedPublishedRequestRows>=>{
    if(sourceRows)return structuredClone(await sourceRows(tx,selection,key));
    const booked=await tx.query(SELECTED_PUBLISHED_REQUEST_SQL,[selection.tenantId,selection.occurrenceId,selection.planId,key.routeId,key.requestId,key.direction]),scope=scopeFrom(booked);
    if(!scope)return{booked,operation:[],place:[]};
    const operation=await tx.query(SELECTED_REQUEST_OPERATION_SQL,[selection.tenantId,key.requestId,scope.requestVersion]);
    const place=await tx.query(SELECTED_BOOKED_PLACE_SQL,[selection.tenantId,scope.pickupSnapshotId]);return structuredClone({booked,operation,place});
   };
   const decode=(rows:SelectedPublishedRequestRows)=>{
    const scope=scopeFrom(rows.booked);if(!scope)return null;
    const booked=parser.booked(rows.booked,scope);if(!booked||booked.requestId!==scope.requestId||booked.requestVersion!==scope.requestVersion||booked.direction!==scope.direction||!sameIds(booked.riderIds,scope.riderIds))return null;
    const operation=parser.operation(rows.operation,scope),place=parser.place(rows.place,booked.booked);
    if(!operation||!place||operation.requestId!==scope.requestId||operation.requestVersion!==scope.requestVersion||operation.qualification!==qualification||place.qualification!==qualification
     ||place.snapshotDigest!==booked.snapshotDigest||typeof operation.speakerFlag!=="boolean"||!text(place.place.placeId)||!Number.isSafeInteger(place.place.revision)||place.place.revision<0)return null;
    if(![operation.bounds.effectiveFrom,operation.bounds.effectiveTo,operation.bounds.observedAt,place.bounds.effectiveFrom,place.bounds.effectiveTo,place.bounds.observedAt,place.provider.generatedAt,place.provider.freshnessExpiresAt].every(instant))return null;
    return{scope,booked,operation,place};
   };
   const before=await read();if(!decode(before))return null;
   const afterAuthority=structuredClone(await currentAuthority(tx,selection));if(!afterAuthority||canonicalDigest(afterAuthority)!==canonicalDigest(authority)||!await qualified())return null;
   const fresh=await read(),value=decode(fresh);if(!value)return null;
   const identity=(rows:SelectedPublishedRequestRows)=>canonicalDigest([rows.booked,rows.operation,rows.place].map(a=>a.map(({database_now:_clock,...fields})=>fields)));
   if(identity(fresh)!==identity(before))return null;
   const clocks=[...before.booked,...before.operation,...before.place,...fresh.booked,...fresh.operation,...fresh.place].map(r=>r.database_now);
   if(clocks.some(c=>!instant(c)))return null;
   const now=await readCurrentDatabaseClock(tx,(clocks as string[]).concat(seals.map(s=>s.observedAt))),validUntil=Math.min(Date.parse(authority.validUntil),Date.parse(value.operation.bounds.effectiveTo),Date.parse(value.place.bounds.effectiveTo),Date.parse(value.place.provider.freshnessExpiresAt),...seals.map(s=>Date.parse(s.validUntil)));
   if(!now||!Number.isFinite(validUntil)||Date.parse(now)>=validUntil||Date.parse(now)<Date.parse(value.operation.bounds.effectiveFrom)||Date.parse(now)<Date.parse(value.place.bounds.effectiveFrom)||seals.some(s=>Date.parse(now)<Date.parse(s.validFrom)))return null;
   return freeze({requestId:value.scope.requestId,requestVersion:value.scope.requestVersion,direction:value.scope.direction,state:value.booked.state,personIds:[...value.scope.riderIds],place:{...value.place.place},speakerFlag:value.operation.speakerFlag,sourceRevision:identity(fresh),observedAt:now,validUntil:new Date(validUntil).toISOString()});
  }catch{return null;}
 };
}
