import type { Tx } from "@seats/db";
import { textPhone } from "@seats/consent";
import type { HeldPublicationSupplyAccess } from "../../dispatch/src/producer-bindings.ts";
import { departureBucket } from "../../../geo/src/matrix.ts";
import { YES_SUPPLY_SQL, type StoredYes, type RideAlongTravelFacts } from "./matching-supply.ts";
import type { HeldSqlSupplyGrant } from "./matching-held-publication-sql.ts";
import type { SupplySupplement } from "./matching-supply-sql.ts";
import { createHeldStoredFixtureTimingReader, type StoredFixtureTimingOptions } from "./stored-fixture-ports.ts";

import {text,uuid,natural,revision,array,record,time,same,sameTime,qualified,travel,physicalEquipment,carriedRestraints,declaration,ownReservation,driverEndpoint,type Row} from "./stored-supply-data.ts";
const utc=(s:string)=>`to_char(${s} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
const meta=(a:string)=>`${a}.revision::text,${a}.source_ref,${a}.qualification,${utc(a+'.effective_from')} AS effective_from,${utc(a+'.effective_to')} AS effective_to,${utc(a+'.revoked_at')} AS revoked_at`;
const active=(a:string,p:string)=>`${a}.revoked_at IS NULL AND ${a}.effective_from<=${p}::timestamptz AND ${p}::timestamptz<${a}.effective_to`;
/** Exact offer plus CURRENT core facts. Dependent subjects use people_profile,
 * never a claimed/member requirement borrowed from the principal driver. */
export const SUPPLEMENT_BASE_SQL=`/* supply:supplement-base */ WITH observed AS MATERIALIZED(SELECT clock_timestamp() AS now)
 SELECT offered.*,o.tenant_id::text AS tenant_id,o.revision AS occurrence_revision,o.input_version,o.status AS occurrence_status,
 o.fresh_answers_from::text,t.timezone,${utc('observed.now')} AS database_now,
 (observed.now AT TIME ZONE t.timezone)::date::text AS local_today,
 current_setting('seats.tenant_id',true) AS context_tenant,current_setting('seats.actor_id',true) AS context_actor,
 current_setting('transaction_isolation') AS isolation,current_user AS actor_role,session_user AS login_role,
 p.revision AS profile_revision,p.account_state,p.full_time_missionary,
 ${utc('p.missionary_recorded_at')} AS missionary_recorded_at,p.missionary_recorded_by::text,
 ('member'=ANY(m.capabilities)) AS member_active,m.revision::text AS membership_revision,
 h.household_id::text AS household_id,h.revision AS actual_household_revision,
 ${utc('s.updated_at')} AS setup_updated_at,s.driving_vehicle_id::text
 FROM (${YES_SUPPLY_SQL}) offered
 JOIN occurrence o ON o.tenant_id=$1::uuid AND o.occurrence_id=offered.occurrence_id::uuid
 JOIN tenant t ON t.tenant_id=o.tenant_id CROSS JOIN observed
 JOIN people_profile p ON p.tenant_id=o.tenant_id AND p.person_id=offered.driver_person_id::uuid
 JOIN membership m ON m.tenant_id=p.tenant_id AND m.person_id=p.person_id
 JOIN supply_driver_setup s ON s.tenant_id=p.tenant_id AND s.person_id=p.person_id
 JOIN household_member hm ON hm.tenant_id=p.tenant_id AND hm.person_id=p.person_id AND hm.left_on IS NULL
  AND hm.joined_on<=(observed.now AT TIME ZONE t.timezone)::date
 JOIN household h ON h.tenant_id=hm.tenant_id AND h.household_id=hm.household_id
 WHERE offered.offer_id=$3`;
export const SUPPLEMENT_DRIVER_SQL=`/* supply:supplement-driver */ SELECT f.tenant_id::text,f.occurrence_id::text,f.driver_person_id::text,
 ${meta('f')},${utc('f.recorded_at')} AS recorded_at,f.history_revision,f.occurrence_revision,f.profile_revision,f.household_revision,
 ${utc('f.setup_updated_at')} AS setup_updated_at,f.resting,f.served_workload,f.standing_leg_ids,f.two_cars_opt_in
 FROM matching_driver_occurrence_supply_fact f WHERE f.tenant_id=$1::uuid AND f.occurrence_id=$2::uuid AND f.driver_person_id=$3::uuid AND ${active('f','$4')}`;
export const SUPPLEMENT_EQUIPMENT_SQL=`/* supply:supplement-equipment */ SELECT f.vehicle_id::text,${meta('f')},
 ${utc('f.recorded_at')} AS recorded_at,f.physical_revision,f.restraint_positions,f.supported_needs
 FROM matching_vehicle_equipment_fact f WHERE f.vehicle_id=$1::uuid AND ${active('f','$2')}`;
export const SUPPLEMENT_INVENTORY_SQL=`/* supply:supplement-inventory */ SELECT f.tenant_id::text,f.offer_id::text,f.leg,
 ${meta('f')},${utc('f.recorded_at')} AS recorded_at,f.vehicle_revision,${utc('f.offer_answered_at')} AS offer_answered_at,f.provided_restraints
 FROM matching_offer_leg_inventory_fact f WHERE f.tenant_id=$1::uuid AND f.offer_id=$2::uuid AND f.leg=ANY($3::text[]) AND ${active('f','$4')} ORDER BY f.leg`;
/** Reuses Foundation's ONE person-travel source. No recorded_at exists in that
 * schema; its explicit effective interval and current profile revision qualify it. */
export const SUPPLEMENT_PEOPLE_SQL=`/* supply:supplement-people */ SELECT q.person_id::text,q.position::integer,${meta('f')},
 f.tenant_id::text,f.profile_revision,p.revision AS actual_profile_revision,p.car_seat_need,
 h.household_id::text,h.revision AS household_revision,hm.joined_on::text,hm.left_on::text,
 f.restraint_state,f.restraint_kind,f.restraint_supplied_by,f.seat_occupying_equipment,f.travel_needs
 FROM unnest($2::uuid[]) WITH ORDINALITY q(person_id,position)
 JOIN people_profile p ON p.tenant_id=$1::uuid AND p.person_id=q.person_id
 JOIN household_member hm ON hm.tenant_id=p.tenant_id AND hm.person_id=p.person_id AND hm.left_on IS NULL AND hm.joined_on<=$4::date
 JOIN household h ON h.tenant_id=hm.tenant_id AND h.household_id=hm.household_id
 JOIN matching_person_travel_fact f ON f.tenant_id=p.tenant_id AND f.person_id=p.person_id AND ${active('f','$3')} ORDER BY q.position`;
export const SUPPLEMENT_LEGS_SQL=`/* supply:supplement-legs */ SELECT l.leg,l.timing_fact_id::text,
 d.resource_kind AS driver_kind,d.resource_id::text AS driver_id,v.resource_kind AS vehicle_kind,v.resource_id::text AS vehicle_id,
 ${utc('lower(d.during)')} AS driver_from,${utc('upper(d.during)')} AS driver_to,
 ${utc('lower(v.during)')} AS vehicle_from,${utc('upper(v.during)')} AS vehicle_to,
 (lower_inc(d.during) AND NOT upper_inc(d.during) AND NOT isempty(d.during)) AS driver_half_open,
 (lower_inc(v.during) AND NOT upper_inc(v.during) AND NOT isempty(v.during)) AS vehicle_half_open,
 f.origin_place_id,f.origin_place_revision,f.destination_place_id,f.destination_place_revision,
 ${utc('f.departure_at')} AS departure_at,${utc('f.freshness_expires_at')} AS freshness_expires_at,mx.matrix_entries
 FROM supply_offer_leg l JOIN supply_offer o ON o.tenant_id=l.tenant_id AND o.offer_id=l.offer_id
 JOIN resource_commitment d ON d.tenant_id=l.tenant_id AND d.commitment_id=l.driver_commitment_id
 JOIN resource_commitment v ON v.tenant_id=l.tenant_id AND v.commitment_id=l.vehicle_commitment_id
 JOIN supply_fixture_timing_fact f ON f.tenant_id=l.tenant_id AND f.fact_id=l.timing_fact_id
  AND f.occurrence_id=o.occurrence_id AND f.driver_person_id=o.driver_person_id AND f.vehicle_id=o.vehicle_id AND f.leg=l.leg
 JOIN dispatch_recorded_matrix mx ON mx.tenant_id=f.tenant_id AND mx.matrix_revision=f.matrix_revision
 WHERE l.tenant_id=$1::uuid AND l.offer_id=$2::uuid ORDER BY l.leg`;
export const SUPPLEMENT_CONSENT_SQL=`/* supply:supplement-consent */ SELECT state,route,recorded_by::text,${utc('recorded_at')} AS recorded_at
 FROM text_consent WHERE tenant_id=$1::uuid AND person_id=$2::uuid AND phone=$3`;

const storedFields:readonly (keyof StoredYes)[]=['offer_id','occurrence_id','sunday','driver_person_id','vehicle_id','status','source','phase','channel','answered_at','show_phone_on_day','household_revision','vehicle_revision','start_point','earliest_leave','legs','ride_alongs','occupancy','vehicle_household_id','seat_count','restraint_positions','current_vehicle_revision','retired','member_present','volunteering','license_attested','tier','rest_switch','default_start_point','default_earliest_leave'];
const coreFields=['occurrence_revision','input_version','occurrence_status','fresh_answers_from','timezone','local_today','context_tenant','context_actor','isolation','actor_role','login_role','profile_revision','account_state','full_time_missionary','missionary_recorded_at','missionary_recorded_by','member_active','membership_revision','household_id','actual_household_revision','setup_updated_at','driving_vehicle_id'];
export interface SupplySourceRevision { kind:'driver_history'|'physical_equipment'|'leg_inventory'|'person_travel'; subjectId:string; revision:string; sourceRef:string; qualification:string; effectiveFrom:string; effectiveTo:string }
export interface StoredSupplySupplement extends SupplySupplement {
 providedRestraintsByLeg:NonNullable<SupplySupplement['providedRestraintsByLeg']>;
 rideAlongFactsByLeg:NonNullable<SupplySupplement['rideAlongFactsByLeg']>;
 /** Internal selected-source evidence, not a roster or a disclosure response. */
 sourceRevisions:readonly SupplySourceRevision[];
}
/** Source-only canonical current supplement. Foundation must first adopt reviewed
 * schema/writers/qualified projections and an explicit synthetic timing source.
 * Reads the original RC Tx under the repository-minted held source capability.
 * Does not acquire worker authority, start transactions, write, solve or publish. */
export function createStoredSupplySupplement(options:StoredFixtureTimingOptions){
 const timing=createHeldStoredFixtureTimingReader(options);
 return async(grant:HeldSqlSupplyGrant,stored:StoredYes,tx:Tx,access:HeldPublicationSupplyAccess<Tx>):Promise<StoredSupplySupplement|null>=>{
  // The grant DTO and caller objects never become permission, and must not alias
  // mutable callers across the first capability/database await.
  const g=structuredClone(grant),s=structuredClone(stored),scope=Object.freeze({...g.scope});
  if(!access||typeof access.assertCurrent!=='function')throw Error('Held source capability required');
  const check=()=>access.assertCurrent(tx,scope);
  const query=async(sql:string,params:readonly unknown[])=>{
   await check();const rows=structuredClone(await tx.query<Row>(sql,params));await check();return rows;
  };
  const guarded:Tx={async query<T extends Row>(sql:string,params:readonly unknown[]=[]){return await query(sql,params) as T[];}};
  await check();
  if(!uuid(scope.tenantId)||!uuid(scope.occurrenceId)||!uuid(s.offer_id)||!uuid(s.driver_person_id)||!uuid(s.vehicle_id)
   ||String(g.numericInputVersion)!==scope.inputVersion||!natural(g.numericInputVersion)||!natural(g.occurrenceRevision,1)
   ||!Array.isArray(s.legs)||s.legs.length<1||s.legs.length>2||new Set(s.legs).size!==s.legs.length||!s.legs.every(l=>l==='outbound'||l==='return')
   ||!array(s.ride_alongs,uuid)||new Set(s.ride_alongs).size!==s.ride_alongs.length||s.ride_alongs.includes(s.driver_person_id))return null;
  const baseArgs=[scope.tenantId,scope.occurrenceId,s.offer_id];
  const initial=await query(SUPPLEMENT_BASE_SQL,baseArgs),b=initial[0];
  if(initial.length!==1||!b||storedFields.some(k=>!same(b[k],s[k]))||b.context_tenant!==scope.tenantId||!uuid(b.context_actor)
   ||b.actor_role!=='seats_app'||b.login_role!=='seats_app'||b.isolation!=='read committed'
   ||b.input_version!==g.numericInputVersion||b.occurrence_revision!==g.occurrenceRevision||b.occurrence_status!=='scheduled'
   ||b.sunday!==g.sunday||b.local_today!==g.localDate||!same(b.fresh_answers_from,g.freshAnswersFrom)||!Number.isFinite(time(b.database_now))
   ||b.account_state!=='claimed'||b.member_active!==true||!revision(b.membership_revision)||!natural(b.profile_revision,1)
   ||b.full_time_missionary!==false||b.missionary_recorded_by!==s.driver_person_id||!(time(b.missionary_recorded_at)<=time(b.database_now))
   ||b.household_id!==s.vehicle_household_id||b.actual_household_revision!==s.household_revision||!uuid(b.household_id)
   ||s.retired!==false||s.current_vehicle_revision!==s.vehicle_revision||b.driving_vehicle_id!==s.vehicle_id
   ||s.volunteering!=='driving'||s.license_attested!==true||s.status!=='confirmed'||!natural(s.seat_count,2)||!natural(s.restraint_positions)
   ||!text(s.start_point)||typeof s.earliest_leave!=='string'||!/^([01]\d|2[0-3]):[0-5]\d$/.test(s.earliest_leave)
   ||!(time(s.answered_at)<=time(b.database_now))||(g.freshAnswersFrom!==null&&!(time(s.answered_at)>=time(g.freshAnswersFrom))))return null;
  const now=b.database_now as string;
  const reads=[{sql:SUPPLEMENT_DRIVER_SQL,args:[scope.tenantId,scope.occurrenceId,s.driver_person_id,now]},
   {sql:SUPPLEMENT_EQUIPMENT_SQL,args:[s.vehicle_id,now]},
   {sql:SUPPLEMENT_INVENTORY_SQL,args:[scope.tenantId,s.offer_id,s.legs,now]},
   {sql:SUPPLEMENT_PEOPLE_SQL,args:[scope.tenantId,s.ride_alongs,now,g.localDate]}];
  const sources:Row[][]=[];for(const r of reads)sources.push(await query(r.sql,r.args));
  const [drivers,equipment,inventories,people]=sources as [Row[],Row[],Row[],Row[]],d=drivers[0],e=equipment[0];
  if(drivers.length!==1||equipment.length!==1||!d||!e||sources.some((rows,i)=>rows.some(r=>!qualified(r,time(now),i!==3))))return null;
  if(d.tenant_id!==scope.tenantId||d.occurrence_id!==scope.occurrenceId||d.driver_person_id!==s.driver_person_id
   ||d.occurrence_revision!==g.occurrenceRevision||d.profile_revision!==b.profile_revision||d.household_revision!==b.actual_household_revision
   ||!sameTime(d.setup_updated_at,b.setup_updated_at)||!text(d.history_revision)||typeof d.resting!=='boolean'||!natural(d.served_workload)
   ||typeof d.two_cars_opt_in!=='boolean'||!array(d.standing_leg_ids,(v):v is string=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:(outbound|return)$/i.test(v))
   ||new Set(d.standing_leg_ids).size!==d.standing_leg_ids.length)return null;
  const equipmentData=physicalEquipment(e,s.vehicle_id,s.vehicle_revision,s.restraint_positions,time(now));if(!equipmentData)return null;
  if(people.length!==s.ride_alongs.length||people.some((p,i)=>p.tenant_id!==scope.tenantId||p.person_id!==s.ride_alongs[i]||p.position!==i+1
   ||p.household_id!==b.household_id||p.household_revision!==b.actual_household_revision||!natural(p.profile_revision,1)||p.profile_revision!==p.actual_profile_revision))return null;
  const rideAlongs=people.map(travel);if(rideAlongs.some(p=>p===null))return null;
  const providedRestraintsByLeg:StoredSupplySupplement['providedRestraintsByLeg']={},rideAlongFactsByLeg:StoredSupplySupplement['rideAlongFactsByLeg']={};
  if(inventories.length!==s.legs.length||new Set(inventories.map(r=>r.leg)).size!==s.legs.length)return null;
  for(const leg of s.legs){
   const inv=inventories.find(r=>r.leg===leg),decl=s.occupancy?.[leg];
   if(!inv||!decl)return null;
   const carried=carriedRestraints(inv,scope.tenantId,s.offer_id,s.vehicle_revision,s.answered_at,time(now));
   const ids=declaration(decl,s.driver_person_id,s.answered_at,rideAlongs.map(p=>p!.id));
   if(!carried||!ids)return null;
   providedRestraintsByLeg[leg]=[...carried];
   rideAlongFactsByLeg[leg]=ids.map(id=>structuredClone(rideAlongs.find(p=>p!.id===id)!));
  }
  const declared=new Set(s.legs.flatMap(l=>s.occupancy[l]!.person_ids));if(declared.size!==s.ride_alongs.length||s.ride_alongs.some(id=>!declared.has(id)))return null;
  // Canonical number selection, no copied contact preference algorithm. This is
  // current delivery suppression only, never historical SMS acceptance evidence.
  const phone=await textPhone(guarded,s.driver_person_id);if(!phone||!text(phone.phone))return null;
  const consentArgs=[scope.tenantId,s.driver_person_id,phone.phone],consents=await query(SUPPLEMENT_CONSENT_SQL,consentArgs),c=consents[0];
  if(consents.length!==1||!c||!['given','stopped','disputed'].includes(String(c.state))||!text(c.route)||!uuid(c.recorded_by)||!(time(c.recorded_at)<=time(now)))return null;
  const timingScope={...(g.eventPreviewDigest === undefined ? {} : {eventPreviewDigest:g.eventPreviewDigest}),tenantId:scope.tenantId,occurrenceId:scope.occurrenceId,occurrenceRevision:g.occurrenceRevision,inputVersion:g.numericInputVersion,
   driverId:s.driver_person_id,vehicleId:s.vehicle_id,legs:[...s.legs],startPoint:s.start_point,earliestLeave:s.earliest_leave};
  const timingRead=structuredClone(await timing(tx,timingScope,access));await check();if(!timingRead)return null;
  const legRows=await query(SUPPLEMENT_LEGS_SQL,[scope.tenantId,s.offer_id]);
  if(legRows.length!==s.legs.length||new Set(legRows.map(r=>r.leg)).size!==s.legs.length)return null;
  const legs:SupplySupplement['legs']={};
  for(const leg of s.legs){const l=legRows.find(r=>r.leg===leg),w=timingRead.windows.find(w=>w.leg===leg);
   if(!l||!w?.recordedFact||!ownReservation(l,w,s.driver_person_id,s.vehicle_id))return null;
   const endpoint=driverEndpoint(leg,l);if(!endpoint)return null;
   legs[leg]={origin:endpoint,departureBucket:departureBucket(w.recordedFact.departureAt),
    conditions:{directionMatches:true,withinTimeWindow:true,driverAvailable:true,vehicleAvailable:true,membershipActive:true,
     requiredFacts:[{name:'qualified_current_supply_sources',known:true},{name:'exact_offer_timing_and_reservations',known:true}]}};
  }
  // Reobserve source editions/current consent/core and final DB clock. This fixed
  // selected tuple detects revocation/current changes; no whole-tree fingerprints.
  for(let i=0;i<reads.length;i++)if(!same(sources[i],await query(reads[i]!.sql,reads[i]!.args)))return null;
  if(!same(phone,await textPhone(guarded,s.driver_person_id))||!same(consents,await query(SUPPLEMENT_CONSENT_SQL,consentArgs)))return null;
  if(!same(legRows,await query(SUPPLEMENT_LEGS_SQL,[scope.tenantId,s.offer_id])))return null;
  const final=await query(SUPPLEMENT_BASE_SQL,baseArgs),last=final[0];
  if(final.length!==1||!last||[...storedFields,...coreFields].some(k=>!same(b[k],last[k]))||!(time(last.database_now)>=time(now))
   ||sources.some((rows,i)=>rows.some(r=>!qualified(r,time(last.database_now),i!==3)))
   ||legRows.some(l=>!(time(last.database_now)<time(l.freshness_expires_at))||!Array.isArray(l.matrix_entries)
    ||l.matrix_entries.some(cell=>!record(cell)||!record(cell.result)||!(time(last.database_now)<time(cell.result.freshness_expires_at)))))return null;
  const sourceRevisions:SupplySourceRevision[]=[];
  for(const [i,rows] of sources.entries())for(const r of rows)sourceRevisions.push({kind:(['driver_history','physical_equipment','leg_inventory','person_travel'] as const)[i]!,
   subjectId:i===0?s.driver_person_id:i===1?s.vehicle_id:i===2?`${s.offer_id}:${r.leg}`:r.person_id as string,
   revision:r.revision as string,sourceRef:r.source_ref as string,qualification:r.qualification as string,effectiveFrom:r.effective_from as string,effectiveTo:r.effective_to as string});
  return structuredClone({resting:d.resting,servedWorkload:d.served_workload,standingLegIds:d.standing_leg_ids,twoCarsOptIn:d.two_cars_opt_in,
   fullTimeMissionary:false,limitsResolved:true,providedRestraintsByLeg,rideAlongFactsByLeg,legs,consent:c.state==='given'?'allowed':'texts_stopped',
   vehicle:{...equipmentData,providedRestraints:providedRestraintsByLeg[s.legs[0]!]!},rideAlongs:rideAlongs as RideAlongTravelFacts[],sourceRevisions});
 };
}
