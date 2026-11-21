import type {Direction, DriverFacts, Occupant, PlaceRef, Vehicle} from './matching-supply-contract.ts';
import type {OfferWindow} from './offers.ts';
import type {SupplySourceRevision} from './stored-supplement.ts';
import type {StoredFixtureTimingOptions} from './stored-fixture-ports.ts';
import {createStoredFixtureTimingDataParser} from './stored-fixture-ports.ts';
import {supplyHouseholdMembership} from './matching-supply-sql.ts';
import {assertIsoDate} from '../../people/src/dates.ts';
import {departureBucket} from '../../../geo/src/matrix.ts';
import {text,uuid,natural,revision,array,record,time,same,sameTime,qualified,travel,physicalEquipment,carriedRestraints,declaration,ownReservation,driverEndpoint,type Row} from './stored-supply-data.ts';

/** Ordinary selected identities, obtained by the caller from its actual scoped
 * publication source. This object is never an authority/capability token. */
export interface SelectedSupplyLegKey {
 readonly tenantId:string;
 readonly occurrenceId:string;
 readonly inputVersion:string;
 readonly offerId:string;
 readonly driverPersonId:string;
 readonly vehicleId:string;
 readonly direction:Direction;
}
/** Untrusted SQL/RPC values retain unknown types until the SAME supply parsers
 * validate them. An adapter must not turn a row into validated facts by casting.
 */
export type SelectedSqlRow=Readonly<Record<string,unknown>>;
export interface SelectedSupplyLegRows {
 /** Exactly one current offer scalar/core projection. Existing006 BASE aliases,
  * excluding union legs/ride_alongs/occupancy and transport context/role fields.
  * Required tenant_id is projected from the actual offer row, not session data.
  * database_now is observed LAST after collecting this frame's selected rows.
  */
 readonly base:readonly SelectedSqlRow[];
 /** Exactly one actual selected supply_offer_leg row: existing LEG aliases plus
  * declaration:{declared_by,declared_at,count,person_ids} from current persisted
  * selected-leg declaration/named rows, in their actual declared order.
  */
 readonly leg:readonly SelectedSqlRow[];
 /** Existing SUPPLY_PEOPLE_SQL aliases, driver FIRST then only declaration IDs.
  * This is current subject profile/household data, not a claimant/member filter
  * on dependent subjects. Transport owner must scope the underlying read.
  */
 readonly peopleCore:readonly SelectedSqlRow[];
 /** Exactly one matching_vehicle_equipment_fact for selected physical vehicle. */
 readonly physicalEquipment:readonly SelectedSqlRow[];
 /** Exactly one matching_offer_leg_inventory_fact for this offer/direction. */
 readonly legInventory:readonly SelectedSqlRow[];
 /** Existing SUPPLEMENT_PEOPLE_SQL aliases for exactly declared subjects.
  * Empty only if THIS leg has an affirmative persisted count0/person_ids[].
  */
 readonly personTravel:readonly SelectedSqlRow[];
 /** Exactly one raw STORED_FIXTURE_TIMING_SQL data projection for the saved
  * leg.timing_fact_id; includes canonical context/matrix/current source data.
  * No transport actor/role/isolation fields are interpreted as authority here.
  */
 readonly timing:readonly SelectedSqlRow[];
}
export interface SelectedSupplyLegData {
 readonly key:Readonly<SelectedSupplyLegKey>;
 readonly driver:Readonly<DriverFacts>;
 readonly driverHouseholdId:string;
 /** providedRestraints belongs to THIS actual leg, never common/union fallback. */
 readonly vehicle:Readonly<Vehicle>;
 /** Actual selected declaration order. Current householdMembership preserved;
  * inDriverHousehold remains null until D48 selected-driver route composition.
  */
 readonly rideAlongs:readonly Readonly<Occupant>[];
 readonly origin:PlaceRef|'at_venue';
 readonly departureBucket:string;
 /** Exact persisted timing fact/matrix/config/departure, never lower(range) ETA. */
 readonly timing:Readonly<OfferWindow & {recordedFact:NonNullable<OfferWindow['recordedFact']>}>;
 readonly timingFreshness:Readonly<{generatedAt:string;expiresAt:string;matrixBounds:readonly Readonly<{generatedAt:string;expiresAt:string}>[]}>;
 readonly sourceRevisions:readonly SupplySourceRevision[];
 readonly observedAt:Readonly<{before:string;after:string}>;
 /** Minimum actual effective_to / fact / bound matrix-cell expiry. No new TTL.
  * Current-purpose/plan/source must still be rechecked after subsequent awaits.
  */
 readonly validUntil:string;
}
export type ParseSelectedSupplyLeg=(
 key:Readonly<SelectedSupplyLegKey>,
 before:Readonly<SelectedSupplyLegRows>,
 after:Readonly<SelectedSupplyLegRows>,
)=>SelectedSupplyLegData|null;
/** Prospective export signature. Synchronous pure extraction/validation only;
 * exact006 canonical matrix/config helpers and synthetic fixture refs required.
 */
const families=['base','leg','peopleCore','physicalEquipment','legInventory','personTravel','timing'] as const;
const ignored=new Set(['database_now','context_tenant','context_actor','actor_role','login_role','isolation']);
function selectedKey(value:Readonly<SelectedSupplyLegKey>):SelectedSupplyLegKey {
 return {tenantId:value.tenantId,occurrenceId:value.occurrenceId,inputVersion:value.inputVersion,offerId:value.offerId,
  driverPersonId:value.driverPersonId,vehicleId:value.vehicleId,direction:value.direction};
}
function selectedTuple(rows:Readonly<SelectedSupplyLegRows>){
 return families.map(f=>rows[f].map(r=>Object.fromEntries(Object.entries(r).filter(([k])=>!ignored.has(k)))));
}
function date(v:unknown):v is string {
 if(typeof v!=='string')return false;try{assertIsoDate(v);return true;}catch{return false;}
}
function sourceRevision(r:Row,kind:SupplySourceRevision['kind'],subjectId:string):SupplySourceRevision {
 return {kind,subjectId,revision:r.revision as string,sourceRef:r.source_ref as string,qualification:r.qualification as string,
  effectiveFrom:r.effective_from as string,effectiveTo:r.effective_to as string};
}
/** Pure DATA parser. Parsing rows, flags or an identity NEVER attests actual
 * reads or confers a session/source/job/publication grant. Callers own those
 * checks and the current final DB clock after all their subsequent awaits. */
export function createSelectedSupplyLegParser(options:StoredFixtureTimingOptions):ParseSelectedSupplyLeg {
 const timingParser=createStoredFixtureTimingDataParser(options);
 function frame(key:SelectedSupplyLegKey,input:SelectedSupplyLegRows):Omit<SelectedSupplyLegData,'observedAt'>|null {
  if(!record(input)||families.some(f=>!Array.isArray(input[f])||!input[f].every(record)))return null;
  const rows=input as { [K in typeof families[number]]:Row[] };
  if(rows.base.length!==1||rows.leg.length!==1||rows.physicalEquipment.length!==1||rows.legInventory.length!==1||rows.timing.length!==1)return null;
  const b=rows.base[0]!,l=rows.leg[0]!,e=rows.physicalEquipment[0]!,inv=rows.legInventory[0]!,t=rows.timing[0]!;
  // A job-selected leg must not accept the whole offer's union occupants or
  // other direction. Transport metadata may exist but is never permission.
  if(['legs','ride_alongs','occupancy'].some(k=>Object.hasOwn(b,k))||b.tenant_id!==key.tenantId||b.offer_id!==key.offerId||b.occurrence_id!==key.occurrenceId
   ||b.driver_person_id!==key.driverPersonId||b.vehicle_id!==key.vehicleId||b.status!=='confirmed'||b.occurrence_status!=='scheduled'
   ||!natural(b.input_version)||String(b.input_version)!==key.inputVersion||!natural(b.occurrence_revision,1)
   ||!date(b.sunday)||!date(b.local_today)||!text(b.timezone)||!Number.isFinite(time(b.database_now))
   ||!uuid(b.household_id)||b.vehicle_household_id!==b.household_id||!natural(b.household_revision)||b.actual_household_revision!==b.household_revision
   ||!natural(b.vehicle_revision,1)||b.current_vehicle_revision!==b.vehicle_revision||b.retired!==false||b.driving_vehicle_id!==key.vehicleId
   ||!natural(b.seat_count,2)||b.seat_count>15||!natural(b.restraint_positions)||b.restraint_positions>b.seat_count-1
   ||!natural(b.profile_revision,1)||!revision(b.membership_revision)||b.account_state!=='claimed'||b.member_active!==true
   ||b.volunteering!=='driving'||typeof b.license_attested!=='boolean'||typeof b.full_time_missionary!=='boolean'
   ||b.missionary_recorded_by!==key.driverPersonId||!(time(b.missionary_recorded_at)<=time(b.database_now))
   ||!(time(b.setup_updated_at)<=time(b.database_now))||!(time(b.answered_at)<=time(b.database_now))
   ||(b.fresh_answers_from!==null&&!(time(b.fresh_answers_from)<=time(b.answered_at)))
   ||!text(b.start_point)||typeof b.earliest_leave!=='string'||!/^([01]\d|2[0-3]):[0-5]\d$/.test(b.earliest_leave)||l.leg!==key.direction)return null;
  const rawDeclaration=l.declaration;
  if(!record(rawDeclaration)||!array(rawDeclaration.person_ids,uuid)||rawDeclaration.person_ids.includes(key.driverPersonId))return null;
  const ids=declaration(rawDeclaration,key.driverPersonId,b.answered_at as string,rawDeclaration.person_ids);if(!ids||ids.length>14)return null;
  const peopleIds=[key.driverPersonId,...ids],localToday=b.local_today;
  if(rows.peopleCore.length!==peopleIds.length||rows.peopleCore.some((p,i)=>p.tenant_id!==key.tenantId||p.person_id!==peopleIds[i]||p.position!==i+1||p.profile_present!==true
   ||!['male','female','unspecified'].includes(String(p.sex))||(p.birth_date!==null&&!date(p.birth_date))
   ||p.household_id!==b.household_id||p.household_revision!==b.household_revision||!date(p.joined_on)||p.joined_on>localToday||p.left_on!==null))return null;
  const driver=rows.peopleCore[0]!;
  if(driver.member_present!==true||driver.license_attested!==b.license_attested)return null;
  const now=time(b.database_now),equipment=physicalEquipment(e,key.vehicleId,b.vehicle_revision,b.restraint_positions,now);
  const carried=carriedRestraints(inv,key.tenantId,key.offerId,b.vehicle_revision,b.answered_at as string,now);
  if(!equipment||!carried||inv.leg!==key.direction||rows.personTravel.length!==ids.length)return null;
  const rideAlongs:Occupant[]=[];
  for(const [i,p] of rows.personTravel.entries()){
   const core=rows.peopleCore[i+1]!;
   if(p.tenant_id!==key.tenantId||p.person_id!==ids[i]||p.position!==i+1||!qualified(p,now,false)
    ||!natural(p.profile_revision,1)||p.actual_profile_revision!==p.profile_revision||p.household_id!==b.household_id
    ||p.household_revision!==b.household_revision||!date(p.joined_on)||p.joined_on>b.local_today||p.left_on!==null)return null;
   const interpreted=travel(p),coreHousehold=supplyHouseholdMembership(key.tenantId,p.person_id as string,core);
   if(!interpreted||!coreHousehold||!same(interpreted.householdMembership,coreHousehold))return null;
   rideAlongs.push({...interpreted,role:'ride_along',inDriverHousehold:null,sex:core.sex==='unspecified'?null:core.sex as 'male'|'female',birthDate:core.birth_date as string|null});
  }
  // Pure timing identity/data checks are shared with self and held readers.
  // This call cannot manufacture either reader's transport capability.
  const timing=timingParser({tenantId:key.tenantId,occurrenceId:key.occurrenceId,occurrenceRevision:b.occurrence_revision,inputVersion:b.input_version,
   driverId:key.driverPersonId,vehicleId:key.vehicleId,legs:[key.direction],startPoint:b.start_point,earliestLeave:b.earliest_leave},rows.timing,b.database_now as string);
  const w=timing?.windows[0];
  if(!w?.recordedFact||!ownReservation(l,w,key.driverPersonId,key.vehicleId)||t.occurrence_date!==b.sunday
   ||t.actual_household_id!==b.household_id||t.actual_household_revision!==b.household_revision||t.actual_vehicle_revision!==b.vehicle_revision
   ||!sameTime(t.actual_setup_updated_at,b.setup_updated_at)||!sameTime(l.freshness_expires_at,t.freshness_expires_at)
   ||!same(l.matrix_entries,t.matrix_entries)||!Array.isArray(t.matrix_entries)
   ||['origin_place_id','origin_place_revision','destination_place_id','destination_place_revision'].some(k=>l[k]!==t[k]))return null;
  const matrixBounds=t.matrix_entries.map(cell=>{
   if(!record(cell)||!record(cell.result)||!Number.isFinite(time(cell.result.generated_at))||!Number.isFinite(time(cell.result.freshness_expires_at)))throw Error('missing matrix bounds');
   return {generatedAt:cell.result.generated_at as string,expiresAt:cell.result.freshness_expires_at as string};
  });
  const bounds=[time(e.effective_to),time(inv.effective_to),...rows.personTravel.map(p=>time(p.effective_to)),time(t.freshness_expires_at),...matrixBounds.map(m=>time(m.expiresAt))];
  const validUntil=Math.min(...bounds);if(!Number.isFinite(validUntil)||now>=validUntil)return null;
  const endpoint=driverEndpoint(key.direction,l);if(!endpoint)return null;
  return {key:selectedKey(key),driver:{id:key.driverPersonId,sex:driver.sex==='unspecified'?null:driver.sex as 'male'|'female',birthDate:driver.birth_date as string|null,
   licenseAttested:driver.license_attested as boolean,fullTimeMissionary:b.full_time_missionary},driverHouseholdId:b.household_id,
   vehicle:{vehicleId:key.vehicleId,declaredSeats:b.seat_count,...equipment,providedRestraints:[...carried]},rideAlongs,
   origin:endpoint,departureBucket:departureBucket(w.recordedFact.departureAt),
   timing:{...w,recordedFact:{...w.recordedFact}},timingFreshness:{generatedAt:t.generated_at as string,expiresAt:t.freshness_expires_at as string,matrixBounds},
   sourceRevisions:[sourceRevision(e,'physical_equipment',key.vehicleId),sourceRevision(inv,'leg_inventory',key.offerId+':'+key.direction),...rows.personTravel.map(p=>sourceRevision(p,'person_travel',p.person_id as string))],
   validUntil:new Date(validUntil).toISOString()};
 }
 return (requested,before,after)=>{
  try{
   const key=selectedKey(requested),first=structuredClone(before),last=structuredClone(after);
   if(!key||![key.tenantId,key.occurrenceId,key.offerId,key.driverPersonId,key.vehicleId].every(uuid)
    ||typeof key.inputVersion!=='string'||!/^(0|[1-9][0-9]*)$/.test(key.inputVersion)||!Number.isSafeInteger(Number(key.inputVersion))
    ||!['outbound','return'].includes(key.direction))return null;
   const a=frame(key,first),b=frame(key,last);if(!a||!b||!same(selectedTuple(first),selectedTuple(last)))return null;
   const from=first.base[0]!.database_now,to=last.base[0]!.database_now;
   if(!(time(to)>=time(from)))return null;
   return structuredClone({...b,observedAt:{before:from as string,after:to as string}});
  }catch{return null;}
 };
}

