/** Restricted SAME-Tx fact read. Canonical session/worker purpose is supplied by
 * its real composition; a request/household DTO or synthetic label grants none.
 * Exact proposed Foundation matching-facts001 schema, not yet installed here. */
import { canonicalDigest } from "../../../../packages/shared/src/digest.ts";
import { allowsLocalSyntheticSource,type SyntheticSourceScope } from "../../../../packages/db/src/local-synthetic-runtime.ts";
import { ageOn,assertIsoDate } from "../../../../packages/domain/people/src/dates.ts";
import type { PublicationTx } from "../../../../packages/domain/dispatch/src/publication-sql.ts";
import type { SundayMatchScope } from "../../../../packages/matching/src/sunday-input.ts";
import type { Occupant } from "../../../../packages/policy/src/types.ts";
export interface RestrictedRiderSelection extends SundayMatchScope {
 requestId:string;occurrenceRevision:string;direction:"outbound"|"return";personIds:readonly string[];
}
export interface RestrictedRiderAuthority { actorId:string;authorityRevision:string;entry:"producer-session"|"worker-lease" }
export interface RestrictedRiderFactsOptions {
 /** Genuine exact worker source/job RPC; no worker broad SELECT fallback. */
 sourceRows?(tx:PublicationTx,selection:RestrictedRiderSelection):Promise<readonly RestrictedRiderSourceRow[]>;
 /** Real original-request or worker source/lease purpose reader, not boolallow.
  * It must constrain EXACT selection/people and recheck current same-Tx purpose. */
 currentAuthority(tx:PublicationTx,selection:RestrictedRiderSelection):Promise<RestrictedRiderAuthority|null>;
 qualification:"synthetic-fixture"|"accepted-configuration";
 expectedSources:ReadonlyMap<string,{sourceRef:string;revision:string}>;
 localSyntheticContext?:unknown;syntheticScope?:SyntheticSourceScope;
}
/** Owned provisional structural bridge to D47 consumer018; inherited bool-only
 * canonical demand annotation is intentionally not claimed until reviewed merge. */
export interface RestrictedMatchingRiderFacts {authorized:boolean;isChild:boolean|null;occupant:Occupant|null}
export interface RestrictedRiderFact {
 personId:string;isChild:boolean|null;occupant:Occupant;profileRevision:string;travelFactRevision:string;
 sourceRef:string;householdRevision:string;observedAt:string;
}
export const RESTRICTED_RIDER_SQL=`WITH observed AS MATERIALIZED(SELECT clock_timestamp() AS now)
 SELECT rp.person_id::text,p.birth_date::text,p.sex,p.car_seat_need,p.revision AS profile_revision,
 q.version AS request_version,o.input_version,o.revision AS occurrence_revision,o.local_date::text AS occurrence_date,
 f.revision::text AS fact_revision,f.source_ref,f.qualification,f.profile_revision AS bound_profile_revision,
 f.effective_from::text,f.effective_to::text,f.revoked_at::text,f.restraint_state,f.restraint_kind,f.restraint_supplied_by,
 f.seat_occupying_equipment,f.travel_needs,hm.household_id::text,h.revision AS household_revision,
 (hm.person_id IS NOT NULL) AS has_household,to_jsonb(hm) AS household_link,
 current_setting('seats.tenant_id',true) AS context_tenant,current_setting('seats.actor_id',true) AS context_actor,
 current_setting('transaction_isolation') AS isolation,observed.now::text AS database_now
 FROM ride_request q JOIN request_person rp ON rp.tenant_id=q.tenant_id AND rp.request_id=q.request_id
 JOIN request_rider_leg rl ON rl.tenant_id=q.tenant_id AND rl.request_id=q.request_id AND rl.occurrence_id=q.occurrence_id
 AND rl.person_id=rp.person_id AND rl.leg=$5 AND rl.active
 JOIN request_leg l ON l.tenant_id=q.tenant_id AND l.request_id=q.request_id AND l.leg=rl.leg
 AND l.intent='required' AND l.state IN('confirmed','assigned','unmet')
 JOIN occurrence o ON o.tenant_id=q.tenant_id AND o.occurrence_id=q.occurrence_id AND o.status='scheduled'
 JOIN tenant t ON t.tenant_id=o.tenant_id
 JOIN people_profile p ON p.tenant_id=rp.tenant_id AND p.person_id=rp.person_id AND p.account_state<>'merged'
 CROSS JOIN observed
 LEFT JOIN matching_person_travel_fact f ON f.tenant_id=p.tenant_id AND f.person_id=p.person_id
 AND f.revoked_at IS NULL AND f.effective_from<=observed.now AND observed.now<f.effective_to
 LEFT JOIN household_member hm ON hm.tenant_id=p.tenant_id AND hm.person_id=p.person_id AND hm.left_on IS NULL
 AND hm.joined_on<=(observed.now AT TIME ZONE t.timezone)::date
 LEFT JOIN household h ON h.tenant_id=hm.tenant_id AND h.household_id=hm.household_id
 WHERE q.tenant_id=$1::uuid AND q.occurrence_id=$2::uuid AND q.request_id=$3::uuid AND rp.person_id=ANY($4::uuid[])
 ORDER BY rp.person_id`;
export interface RestrictedRiderSourceRow extends Record<string,unknown> {
 person_id:string;birth_date:string|null;sex:string;car_seat_need:string;profile_revision:number;request_version:number;input_version:number;occurrence_revision:number;occurrence_date:string;
 fact_revision:string;source_ref:string;qualification:string;bound_profile_revision:number;effective_from:string;effective_to:string;revoked_at:string|null;
 restraint_state:string;restraint_kind:unknown;restraint_supplied_by:unknown;seat_occupying_equipment:number|null;travel_needs:unknown;
 household_id:string|null;household_revision:number|null;has_household:boolean;household_link:unknown;
 context_tenant:string;context_actor:string;isolation:string;database_now:string;
}
type Row=RestrictedRiderSourceRow;
const natural=(n:unknown):n is number=>typeof n==="number"&&Number.isSafeInteger(n)&&n>=0;
const revision=(v:unknown):v is string=>typeof v==="string"&&/^[1-9]\d*$/.test(v);
const instant=(v:unknown):v is string=>typeof v==="string"&&Number.isFinite(Date.parse(v));
const sameIds=(a:readonly string[],b:readonly string[])=>JSON.stringify([...a].sort())===JSON.stringify([...b].sort());
export function createSqlRestrictedRiderFacts(options:RestrictedRiderFactsOptions) {
 const {currentAuthority,qualification,localSyntheticContext,sourceRows}=options;
 const syntheticScope=options.syntheticScope?Object.freeze({...options.syntheticScope}):undefined;
 const expectedSources=new Map([...options.expectedSources].map(([id,source])=>[id,Object.freeze({...source})]));
 return async(tx:PublicationTx,submitted:RestrictedRiderSelection):Promise<readonly RestrictedRiderFact[]|null>=>{
  const selection=Object.freeze({...submitted,personIds:Object.freeze([...submitted.personIds])});
  if(typeof currentAuthority!=="function" || !selection.personIds.length || new Set(selection.personIds).size!==selection.personIds.length
   || !["outbound","return"].includes(selection.direction) || !["synthetic-fixture","accepted-configuration"].includes(qualification))return null;
  const before=structuredClone(await currentAuthority(tx,selection));if(!before?.actorId||!before.authorityRevision||!["producer-session","worker-lease"].includes(before.entry)
   || (before.entry==="worker-lease"&&typeof sourceRows!=="function"))return null;
  const qualified=async()=>qualification==="accepted-configuration" || !!syntheticScope && syntheticScope.tenantId===selection.tenantId
   && await allowsLocalSyntheticSource(localSyntheticContext,{query:async(sql)=>({rows:await tx.query(sql)})},syntheticScope);
  if(!await qualified())return null;
  const read=async()=>structuredClone(sourceRows?await sourceRows(tx,selection):await tx.query<Row>(RESTRICTED_RIDER_SQL,[selection.tenantId,selection.occurrenceId,selection.requestId,[...selection.personIds],selection.direction]));
  const rows=await read();
  if(rows.length!==selection.personIds.length || !sameIds(rows.map(r=>r.person_id),selection.personIds))return null;
  const facts:RestrictedRiderFact[]=[];
  for(const row of rows){
   const expected=expectedSources.get(row.person_id);
   if(!expected || row.context_tenant!==selection.tenantId || row.context_actor!==before.actorId || row.isolation!=="read committed"
    || !natural(row.input_version) || String(row.input_version)!==selection.inputVersion || !natural(row.request_version)||row.request_version<1
    || !natural(row.occurrence_revision)||String(row.occurrence_revision)!==selection.occurrenceRevision
    || !natural(row.profile_revision)||row.profile_revision<1 || row.bound_profile_revision!==row.profile_revision
    || !revision(row.fact_revision)||row.fact_revision!==expected.revision || !row.source_ref?.trim()||row.source_ref!==expected.sourceRef
    || row.qualification!==qualification || row.revoked_at!==null || !instant(row.database_now)||!instant(row.effective_from)||!instant(row.effective_to)
    || Date.parse(row.effective_from)>Date.parse(row.database_now)||Date.parse(row.database_now)>=Date.parse(row.effective_to)
    || row.restraint_state==="unknown" || !["none","declared"].includes(row.restraint_state)
    || !natural(row.seat_occupying_equipment)||!Array.isArray(row.travel_needs)||!["none","needed"].includes(row.car_seat_need)
    || typeof row.has_household!=="boolean" || (row.has_household && (!row.household_id||!natural(row.household_revision)||!row.household_link||typeof row.household_link!=="object"))
    || (!row.has_household && (row.household_id!==null||row.household_revision!==null||row.household_link!==null)) )return null;
   const needs:Occupant["travelNeeds"][number][]=[];
   for(const item of row.travel_needs){if(!item||typeof item!=="object"||Object.keys(item).length!==2||!("code"in item)||!("representable"in item)
     ||typeof item.code!=="string"||!item.code.trim()||typeof item.representable!=="boolean")return null;needs.push({code:item.code,representable:item.representable});}
   let restraint:Occupant["restraint"]=null;
   if(row.restraint_state==="declared"){
    if(!["infant_seat","convertible_seat","booster_seat"].includes(String(row.restraint_kind)) || !["rider","vehicle"].includes(String(row.restraint_supplied_by)))return null;
    restraint={kind:row.restraint_kind as NonNullable<Occupant["restraint"]>["kind"],suppliedBy:row.restraint_supplied_by as "rider"|"vehicle"};
   }else if(row.restraint_kind!==null || row.restraint_supplied_by!==null || row.car_seat_need==="needed")return null;
   let isChild:boolean|null=null;
   try{assertIsoDate(row.occurrence_date);if(row.birth_date!==null){assertIsoDate(row.birth_date);const age=ageOn(row.birth_date,row.occurrence_date);if(age<0)return null;isChild=age<18;}}catch{return null;}
   const householdRevision=canonicalDigest({personId:row.person_id,link:row.household_link,householdId:row.household_id,householdRevision:row.household_revision});
   facts.push({personId:row.person_id,isChild,profileRevision:String(row.profile_revision),travelFactRevision:row.fact_revision,sourceRef:row.source_ref,
    householdRevision,observedAt:row.database_now,occupant:{id:row.person_id,sex:row.sex==="male"||row.sex==="female"?row.sex:null,birthDate:row.birth_date,
     role:"rider",inDriverHousehold:null,householdMembership:{householdId:row.has_household?row.household_id:null,sourceRevision:householdRevision},
     restraint,seatOccupyingEquipment:row.seat_occupying_equipment,travelNeeds:needs}});
  }
  // No SELECT FOR SHARE requiring UPDATE on app-read-only facts. Canonical
  // mutex/writer agreement plus actual current source/core/time re-read required.
  const after=structuredClone(await currentAuthority(tx,selection));if(!after||canonicalDigest(after)!==canonicalDigest(before)||!await qualified())return null;
  const fresh=await read();
  const identity=(r:Row)=>{const{database_now:_now,...fields}=r;return canonicalDigest(fields);};
  if(fresh.length!==rows.length || fresh.some((r,i)=>identity(r)!==identity(rows[i]!) || !instant(r.database_now)
   || Date.parse(r.database_now)<Date.parse(rows[i]!.database_now) || Date.parse(r.database_now)>=Date.parse(r.effective_to)))return null;
  return facts.map((f,i)=>({...f,observedAt:fresh[i]!.database_now}));
 };
}

/** D47 fifth stored-request context. `requesterId` remains a record owner and is
 * deliberately never reinterpreted as the authenticated service principal. */
export interface MatchingRiderRequestContext {requestId:string;direction:"outbound"|"return";occurrenceRevision:number}
export function createRestrictedMatchingRiderFacts(options:RestrictedRiderFactsOptions){
 const read=createSqlRestrictedRiderFacts(options);
 return async(grant:{scope:SundayMatchScope},tx:PublicationTx,_requesterId:string,personIds:readonly string[],context:Readonly<MatchingRiderRequestContext>)
 :Promise<ReadonlyMap<string,RestrictedMatchingRiderFacts>>=>{
  const ids=[...personIds];
  const unavailable=()=>new Map(ids.map(id=>[id,{authorized:false,isChild:null,occupant:null}] as const));
  if(!context||!context.requestId||!["outbound","return"].includes(context.direction)||!Number.isSafeInteger(context.occurrenceRevision)||context.occurrenceRevision<1)return unavailable();
  const facts=await read(tx,{...grant.scope,requestId:context.requestId,direction:context.direction,occurrenceRevision:String(context.occurrenceRevision),personIds:ids});
  if(!facts)return unavailable();
  return new Map(facts.map(f=>[f.personId,{authorized:true,isChild:f.isChild,occupant:structuredClone(f.occupant)}]));
 };
}
