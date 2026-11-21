/** Bound existing actual restricted rider parser to a selected published request
 * version, with real source/purpose/seal expiry carried to final route validation. */
import {canonicalDigest} from "../../../../packages/shared/src/digest.ts";
import {observeLocalSyntheticSource,type LocalSyntheticValidityObservation} from "../../../../packages/db/src/local-synthetic-runtime.ts";
import type {PublicationTx} from "../../../../packages/domain/dispatch/src/publication-sql.ts";
import {createSqlRestrictedRiderFacts,RESTRICTED_RIDER_SQL,type RestrictedRiderSelection,type RestrictedRiderFactsOptions,type RestrictedRiderSourceRow,type RestrictedRiderFact} from "./rider-facts.ts";
import type {CurrentPublishedAuthority} from "./current-published-eligibility.ts";
import {readCurrentDatabaseClock} from "./current-database-clock.ts";
export interface CurrentRouteRiderSelection extends RestrictedRiderSelection {requestVersion:number}
export interface CurrentRouteRiderOptions extends Omit<RestrictedRiderFactsOptions,"currentAuthority"> {
 /** Genuine original request / exact published-job source purpose, not DTO. */
 currentAuthority(tx:PublicationTx,selection:CurrentRouteRiderSelection):Promise<CurrentPublishedAuthority|null>;
}
export interface CurrentRouteRiders {facts:readonly RestrictedRiderFact[];observedAt:string;validUntil:string;sourceRevision:string}
const instant=(v:unknown):v is string=>typeof v==="string"&&Number.isFinite(Date.parse(v));
function freeze<T>(v:T):T{if(v&&typeof v==="object"&&!Object.isFrozen(v)){Object.values(v).forEach(freeze);Object.freeze(v);}return v;}
export function createSqlCurrentRouteRiders(options:CurrentRouteRiderOptions){
 const{currentAuthority,sourceRows,qualification,localSyntheticContext}=options,syntheticScope=options.syntheticScope?Object.freeze({...options.syntheticScope}):undefined;
 const expectedSources=new Map([...options.expectedSources].map(([id,v])=>[id,Object.freeze({...v})]));
 return async(tx:PublicationTx,submitted:CurrentRouteRiderSelection):Promise<CurrentRouteRiders|null>=>{
  try{
   const selection=freeze(structuredClone(submitted));if(!Number.isSafeInteger(selection.requestVersion)||selection.requestVersion<1)return null;
   const authority=structuredClone(await currentAuthority(tx,selection));
   if(!authority?.actorId||!authority.authorityRevision||!authority.sourceRef||!instant(authority.validUntil)||!["producer-session","worker-lease"].includes(authority.entry)
    ||(authority.entry==="worker-lease"&&!sourceRows))return null;
   const seals:Readonly<LocalSyntheticValidityObservation>[]=[];
   const qualified=async()=>{
    if(qualification==="accepted-configuration")return true;
    if(qualification!=="synthetic-fixture"||!syntheticScope||syntheticScope.tenantId!==selection.tenantId)return false;
    const value=await observeLocalSyntheticSource(localSyntheticContext,{query:async(sql)=>({rows:await tx.query(sql)})},syntheticScope);
    if(!value)return false;seals.push(value);return true;
   };
   if(!await qualified())return null;
   const frames:RestrictedRiderSourceRow[][]=[];
   const readRows=async()=>{const rows=structuredClone(sourceRows?await sourceRows(tx,selection):await tx.query<RestrictedRiderSourceRow>(RESTRICTED_RIDER_SQL,[selection.tenantId,selection.occurrenceId,selection.requestId,[...selection.personIds],selection.direction]));frames.push([...rows]);return rows;};
   const purpose=async()=>{const value=structuredClone(await currentAuthority(tx,selection));return value&&canonicalDigest(value)===canonicalDigest(authority)?value:null;};
   const reader=createSqlRestrictedRiderFacts({qualification,expectedSources,localSyntheticContext,...(syntheticScope?{syntheticScope}:{}),sourceRows:async()=>readRows(),currentAuthority:async()=>purpose()});
   const facts=await reader(tx,selection);if(!facts||!await purpose()||!await qualified())return null;
   // Purpose/qualification awaits cannot leave an older successful data frame.
   await readRows();const first=frames[0];if(!first||frames.length!==3)return null;
   const identity=(rows:readonly RestrictedRiderSourceRow[])=>canonicalDigest(rows.map(({database_now:_clock,...fields})=>fields));
   if(frames.some(frame=>identity(frame)!==identity(first)||frame.some(r=>r.request_version!==selection.requestVersion||!instant(r.database_now)||!instant(r.effective_to))))return null;
   const observations=frames.flatMap(frame=>frame.map(r=>r.database_now)).concat(seals.map(s=>s.observedAt));
   const now=await readCurrentDatabaseClock(tx,observations),validUntil=Math.min(Date.parse(authority.validUntil),...first.map(r=>Date.parse(r.effective_to)),...seals.map(s=>Date.parse(s.validUntil)));
   if(!now||!Number.isFinite(validUntil)||Date.parse(now)>=validUntil||seals.some(s=>Date.parse(now)<Date.parse(s.validFrom)))return null;
   return freeze({facts:structuredClone(facts),observedAt:now,validUntil:new Date(validUntil).toISOString(),sourceRevision:identity(first)});
  }catch{return null;}
 };
}
