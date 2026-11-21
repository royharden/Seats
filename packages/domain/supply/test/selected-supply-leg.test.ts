/** Pure selected DATA controls with scripted SQL fixture values and the real
 * matrix parser. Imported fixture suites repeat24 cases; no DB/RPC/auth proof. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {createSelectedSupplyLegParser,type SelectedSupplyLegRows,type SelectedSupplyLegKey} from '../src/selected-supply-leg.ts';
import {storedSupplementFixture} from './stored-supplement.test.ts';
import type {Direction} from '../src/matching-supply-contract.ts';
type Row=Record<string,unknown>;
const FOREIGN='88888888-8888-4888-8888-888888888888';
function fixture(direction:Direction='outbound'){
 const source=storedSupplementFixture(),s=source.stored,key={...source.grant.scope,offerId:s.offer_id,driverPersonId:s.driver_person_id,vehicleId:s.vehicle_id,direction} satisfies SelectedSupplyLegKey;
 const base:Row={...structuredClone(source.base),tenant_id:key.tenantId};delete base.legs;delete base.ride_alongs;delete base.occupancy;
 const declared=structuredClone(s.occupancy[direction]!),leg=structuredClone(source.legs.find(l=>l.leg===direction)!);leg.declaration=declared;
 const peopleCore:Row[]=[key.driverPersonId,...declared.person_ids].map((person_id,i)=>({tenant_id:key.tenantId,person_id,position:i+1,
  birth_date:i?'2010-01-01':'1980-01-01',sex:i?'female':'male',household_id:base.household_id,household_revision:base.household_revision,
  joined_on:'2020-01-01',left_on:null,profile_present:true,member_present:i===0,license_attested:i===0}));
 const rows:{[K in keyof SelectedSupplyLegRows]:Row[]}={base:[base],leg:[leg],peopleCore,physicalEquipment:[structuredClone(source.equipment)],
  legInventory:[structuredClone(source.inventory.find(l=>l.leg===direction)!)],personTravel:declared.person_ids.map(id=>structuredClone(source.people.find(p=>p.person_id===id)!)),
  timing:[structuredClone(source.tf.rows.find(t=>t.leg===direction)!)]};
 const before=structuredClone(rows),after=structuredClone(rows);after.base[0]!.database_now='2026-10-16T15:00:01Z';
 const parse=createSelectedSupplyLegParser(source.options);
 return {key,before,after,options:source.options,source,parse,read:()=>parse(key,before,after)};
}
function both(f:ReturnType<typeof fixture>,change:(rows:ReturnType<typeof fixture>['before'])=>void){change(f.before);change(f.after);}
test('pure selected leg returns only actual physical/perleg/person/timing facts and real freshness bounds',()=>{
 const f=fixture(),r=f.read();assert.ok(r);assert.equal(r.rideAlongs.length,1);assert.equal(r.vehicle.vehicleId,f.key.vehicleId);
 assert.deepEqual(r.vehicle.providedRestraints,[]);assert.equal(r.rideAlongs[0]!.restraint,null);assert.equal(r.rideAlongs[0]!.inDriverHousehold,null);
 assert.equal(r.rideAlongs[0]!.householdMembership!.householdId,f.before.base[0]!.household_id);
 assert.deepEqual(r.observedAt,{before:'2026-10-16T15:00:00Z',after:'2026-10-16T15:00:01Z'});
 assert.equal(r.validUntil,'2026-10-19T15:00:00.000Z');assert.equal(r.timing.recordedFact.factId,f.before.leg[0]!.timing_fact_id);
 assert.notEqual(r.timing.recordedFact.departureAt,r.timing.from,'reservation lower bound is not ETA');
 assert.equal(r.sourceRevisions.length,3);assert.equal(r.timingFreshness.matrixBounds.length,2);
 for(const field of ['allow','eligible','conditions','limitsResolved','consent','resting','servedWorkload','standingLegIds','twoCarsOptIn','grant','access','phone'])assert.equal(field in r,false,field);
});
test('same offer return leg has its own explicit inventory and empty declaration without outward people',()=>{
 const f=fixture('return'),r=f.read();assert.ok(r);assert.deepEqual(r.vehicle.providedRestraints,['booster_seat']);assert.deepEqual(r.rideAlongs,[]);
 assert.deepEqual(r.origin,{placeId:f.before.leg[0]!.destination_place_id,revision:f.before.leg[0]!.destination_place_revision});assert.equal(r.sourceRevisions.length,2);assert.equal(r.timing.leg,'return');
 assert.equal(r.timing.recordedFact.departureAt,'2026-10-18T17:10:00Z');
});
test('return driver endpoint is the actual saved destination at its revision; no venue or missing-field fallback',()=>{
 const f=fixture('return'),r=f.read();assert.ok(r);assert.deepEqual(r.origin,{placeId:'fictional-home',revision:1});
 assert.notDeepEqual(r.origin,{placeId:f.before.timing[0]!.venue_place_id,revision:f.before.timing[0]!.venue_place_revision});
 for(const value of [null,'']){const a=fixture('return');both(a,rows=>{rows.leg[0]!.destination_place_id=value;rows.timing[0]!.destination_place_id=value;});assert.equal(a.read(),null);}
 const a=fixture('return');both(a,rows=>{rows.leg[0]!.destination_place_revision=99;});assert.equal(a.read(),null);
 const out=fixture('outbound'),outData=out.read();assert.ok(outData);assert.deepEqual(outData.origin,{placeId:out.before.leg[0]!.origin_place_id,revision:out.before.leg[0]!.origin_place_revision});
});
test('result key whitelists exactly seven data fields and cannot echo phone purpose or worker-token extras',()=>{
 const f=fixture('return'),extra={...f.key,allow:true,sourcePurpose:'private-source-purpose',workerToken:'private-worker-token',phone:'+15555550999'};
 const r=f.parse(extra,f.before,f.after);assert.ok(r);assert.deepEqual(r.key,f.key);assert.equal(Object.keys(r.key).length,7);
 const serialized=JSON.stringify(r);for(const value of ['allow','sourcePurpose','workerToken','+15555550999','private-source-purpose','private-worker-token'])assert.equal(serialized.includes(value),false,value);
 let calls=0;const withObject={...extra,workerToken:{assertCurrent(){calls++;}}};assert.ok(f.parse(withObject,f.before,f.after));assert.equal(calls,0,'extra object is neither invoked nor cloned into data');
});
test('missing family, empty or ambiguous selected rows and missing declaration never become known empty',()=>{
 for(const family of ['base','leg','physicalEquipment','legInventory','timing'] as const){const f=fixture();both(f,r=>{r[family].length=0;});assert.equal(f.read(),null,family);}
 for(const family of ['base','leg','physicalEquipment','legInventory','timing','personTravel','peopleCore'] as const){const f=fixture();both(f,r=>{const collection:Row[]=r[family];collection.push(structuredClone(collection[0]!));});assert.equal(f.read(),null,'ambiguous '+family);}
 const f=fixture('return');both(f,r=>{delete r.leg[0]!.declaration;});assert.equal(f.read(),null);
 assert.equal(f.parse(f.key,f.before,null as unknown as SelectedSupplyLegRows),null);
});
test('whole offer union/other leg and wrong declaration scope cannot enter one-job selected data',()=>{
 for(const mode of ['union','other-leg','named-foreign','named-driver','missing-person','wrong-count']){
  const f=fixture();both(f,r=>{
   if(mode==='union')r.base[0]!.ride_alongs=[];if(mode==='other-leg')r.leg[0]!.leg='return';
   const d=r.leg[0]!.declaration as Row;if(mode==='named-foreign')d.person_ids=[FOREIGN];if(mode==='named-driver')d.person_ids=[f.key.driverPersonId];
   if(mode==='missing-person')r.personTravel.length=0;if(mode==='wrong-count')d.count=0;
  });assert.equal(f.read(),null,mode);
 }
});
test('unknown equipment, inventory and travel do not borrow defaults or accept stored allow flags',()=>{
 for(const [family,key] of [['physicalEquipment','restraint_positions'],['physicalEquipment','supported_needs'],['legInventory','provided_restraints'],['personTravel','seat_occupying_equipment'],['personTravel','travel_needs']] as const){
  const f=fixture();both(f,r=>{r[family][0]![key]=null;r[family][0]!.allow=true;});assert.equal(f.read(),null,family+key);
 }
 const f=fixture();both(f,r=>{r.personTravel[0]!.restraint_state='unknown';});assert.equal(f.read(),null);
});
test('all exact selected identity and current profile/setup/household/physical links are required',()=>{
 for(const [family,key,value] of [
  ['base','tenant_id',FOREIGN],['base','offer_id',FOREIGN],['base','driver_person_id',FOREIGN],['base','vehicle_id',FOREIGN],['base','input_version',3],
  ['base','actual_household_revision',5],['base','current_vehicle_revision',4],['base','driving_vehicle_id',FOREIGN],['base','profile_revision',null],
  ['peopleCore','tenant_id',FOREIGN],['peopleCore','profile_present',false],['physicalEquipment','physical_revision',4],
  ['legInventory','offer_id',FOREIGN],['legInventory','leg','return'],['personTravel','actual_profile_revision',3],
  ['personTravel','household_id',FOREIGN],['timing','actual_setup_updated_at','2026-10-15T13:00:00Z'],['timing','occurrence_date','2026-10-19']
 ] as const){const f=fixture();both(f,r=>{r[family][0]![key]=value;});assert.equal(f.read(),null,`${family}:${key}`);}
});
test('actual dependent profile needs no claimed membership and unknown demographics stay nullable data',()=>{
 const f=fixture();both(f,r=>{r.peopleCore[1]!.member_present=false;r.peopleCore[1]!.birth_date=null;r.peopleCore[1]!.sex='unspecified';});
 const r=f.read();assert.ok(r);assert.equal(r.rideAlongs[0]!.birthDate,null);assert.equal(r.rideAlongs[0]!.sex,null);
 both(f,r=>{r.peopleCore[0]!.member_present=false;});assert.equal(f.read(),null);
});
test('known negative license/missionary facts are data for actual hardpolicy, never parser permission',()=>{
 const f=fixture();both(f,r=>{r.base[0]!.license_attested=false;r.peopleCore[0]!.license_attested=false;r.base[0]!.full_time_missionary=true;});
 const r=f.read();assert.ok(r);assert.equal(r.driver.licenseAttested,false);assert.equal(r.driver.fullTimeMissionary,true);assert.equal('allow' in r,false);
 both(f,r=>{r.base[0]!.full_time_missionary=null;});assert.equal(f.read(),null);
});
test('purpose/role/held access cannot be supplied to or minted by data parsing',()=>{
 const f=fixture();both(f,r=>{r.base[0]!.actor_role='fake privileged';r.base[0]!.context_tenant=FOREIGN;r.timing[0]!.actor_role='seats_worker';r.timing[0]!.context_actor=FOREIGN;});
 const r=f.read();assert.ok(r);assert.equal('access' in r,false);assert.equal('disposition' in r,false);
 // No role/allow value can rescue an actually foreign selected source.
 both(f,r=>{r.timing[0]!.tenant_id=FOREIGN;r.timing[0]!.allow=true;});assert.equal(f.read(),null);
});
test('qualified edition provenance, current revision and interval bounds cannot be guessed',()=>{
 for(const family of ['physicalEquipment','legInventory','personTravel'] as const)for(const [key,value] of [
  ['revision','01'],['source_ref',''],['qualification','assumed'],['revoked_at','2026-10-16T14:00:00Z'],['effective_from','2026-10-17T00:00:00Z'],['effective_to','2026-10-16T15:00:00Z']
 ] as const){const f=fixture();both(f,r=>{r[family][0]![key]=value;});assert.equal(f.read(),null,`${family}:${key}`);}
 const f=fixture();both(f,r=>{r.physicalEquipment[0]!.recorded_at='2026-10-17T00:00:00Z';});assert.equal(f.read(),null);
});
test('later actual observation invalidates early source even without changes to its valid-looking row',()=>{
 for(const family of ['physicalEquipment','legInventory','personTravel'] as const){const f=fixture();both(f,r=>{r[family][0]!.effective_to='2026-10-16T15:00:01Z';});assert.equal(f.read(),null,family);}
 const f=fixture();f.after.base[0]!.database_now='2026-10-16T14:59:59Z';assert.equal(f.read(),null);
 const a=fixture();both(a,r=>{r.base[0]!.database_now='2026-10-16T14:59:59Z';});assert.equal(a.read(),null,'timing observation cannot be newer than frame clock');
});
test('matrix/fact expiry is revalidated at final observation, with earliest real bound returned',()=>{
 const f=fixture();both(f,r=>{r.physicalEquipment[0]!.effective_to='2026-10-16T15:05:00Z';});assert.equal(f.read()!.validUntil,'2026-10-16T15:05:00.000Z');
 const a=fixture();both(a,r=>{r.timing[0]!.freshness_expires_at='2026-10-16T15:00:01Z';r.leg[0]!.freshness_expires_at='2026-10-16T15:00:01Z';});assert.equal(a.read(),null);
});
test('saved timing fact, own resource identity, half-open coverage and exact origin/matrix agree',()=>{
 for(const [key,value] of [['timing_fact_id',FOREIGN],['driver_id',FOREIGN],['vehicle_kind','driver'],['driver_half_open',false],['vehicle_to','2026-10-18T13:59:00Z'],['origin_place_id','other-origin']] as const){
  const f=fixture();both(f,r=>{r.leg[0]![key]=value;});assert.equal(f.read(),null,key);
 }
 const f=fixture();both(f,r=>{r.leg[0]!.matrix_entries=[];});assert.equal(f.read(),null);
});
test('selected row edits between observations are not authorized by a fresh later clock',()=>{
 for(const family of ['physicalEquipment','legInventory','personTravel'] as const){const f=fixture();f.after[family][0]!.revision='2';assert.equal(f.read(),null,family);}
 const f=fixture();f.after.peopleCore[1]!.sex='male';assert.equal(f.read(),null);
});
test('invalid instants, dates, canonical input stamps and malformed JSON fail closed without I/O',()=>{
 for(const value of ['07','-1','NaN','9007199254740992']){const f=fixture();f.key.inputVersion=value;assert.equal(f.read(),null,value);}
 const f=fixture();both(f,r=>{r.base[0]!.database_now='2026-02-31T15:00:00Z';});assert.equal(f.read(),null);
 const invalidTiming=fixture();both(invalidTiming,r=>{r.timing[0]!.generated_at='2026-02-31T15:00:00Z';});assert.equal(invalidTiming.read(),null);
 assert.equal(f.parse(f.key,undefined as unknown as SelectedSupplyLegRows,f.after),null);
 const a=fixture();both(a,r=>{r.personTravel[0]!.travel_needs=[{code:'fixture',representable:'yes'}];});assert.equal(a.read(),null);
});
test('caller rows/key/options and returned nested data have no mutable aliases across injected canonical helper',()=>{
 const f=fixture();let changed=false;const digest=f.options.matrixIdentity.recordedMatrixDigest;
 const options={...f.options,matrixIdentity:{...f.options.matrixIdentity,recordedMatrixDigest:(source:Parameters<typeof digest>[0])=>{
  if(!changed){changed=true;f.key.offerId=FOREIGN;f.before.peopleCore[1]!.sex='male';f.after.leg[0]!.declaration={count:99};}return digest(source);
 }}};
 const parse=createSelectedSupplyLegParser(options);options.fixtureRef='changed-after-construction';const r=parse(f.key,f.before,f.after);assert.ok(r);assert.notEqual(r.key.offerId,FOREIGN);assert.equal(r.rideAlongs[0]!.sex,'female');
 const a=fixture(),result=a.read()!;(result.vehicle.restraintPositions![0]!.fits as string[]).push('mutated');assert.equal((a.before.physicalEquipment[0]!.restraint_positions as {fits:string[]}[])[0]!.fits.length,1);
});
// Exact-canonical source binding harness only, never a product fixture.
export {fixture as selectedSupplyFixture};
