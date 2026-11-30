/** Scripted SQL and real timing/parser execution only. Imported timing suite's
 * 13 cases are repeated by Node; these are NOT additional PostgreSQL/RLS proof. */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { Tx } from '@seats/db';
import type { HeldPublicationSupplyAccess } from '../../dispatch/src/producer-bindings.ts';
import type { HeldSqlSupplyGrant } from '../src/matching-held-publication-sql.ts';
import type { StoredYes } from '../src/matching-supply.ts';
import { createStoredSupplySupplement,SUPPLEMENT_BASE_SQL,SUPPLEMENT_DRIVER_SQL,SUPPLEMENT_EQUIPMENT_SQL,SUPPLEMENT_INVENTORY_SQL,SUPPLEMENT_PEOPLE_SQL,SUPPLEMENT_LEGS_SQL,SUPPLEMENT_CONSENT_SQL } from '../src/stored-supplement.ts';
import { STORED_FIXTURE_TIMING_SQL,createHeldStoredFixtureTimingReader } from '../src/stored-fixture-ports.ts';
import { storedTimingFixture,storedTimingScope,storedTimingIdentity,fixtureRef,authorityRef } from './stored-fixture-ports.test.ts';

const CHILD='11111111-1111-4111-8111-111111111111',OFFER='77777777-7777-4777-8777-777777777777',LEADER='99999999-9999-4999-8999-999999999999';
type Row=Record<string,unknown>;
function fixture(){
 const tf=storedTimingFixture(),ts=structuredClone(storedTimingScope),t=tf.rows[0]!;
 const scope={tenantId:ts.tenantId,occurrenceId:ts.occurrenceId,inputVersion:String(ts.inputVersion)};
 const stored:StoredYes={offer_id:OFFER,occurrence_id:ts.occurrenceId,sunday:'2026-10-18',driver_person_id:ts.driverId,vehicle_id:ts.vehicleId,
  status:'confirmed',source:'friday_yes',phase:'before_cutoff',channel:'app',answered_at:'2026-10-15T16:00:00Z',show_phone_on_day:false,
  household_revision:4,vehicle_revision:3,start_point:ts.startPoint,earliest_leave:ts.earliestLeave,legs:['outbound','return'],ride_alongs:[CHILD],
  occupancy:{outbound:{declared_by:ts.driverId,declared_at:'2026-10-15T16:00:00Z',count:1,person_ids:[CHILD]},return:{declared_by:ts.driverId,declared_at:'2026-10-15T16:00:00Z',count:0,person_ids:[]}},
  vehicle_household_id:t.household_id,seat_count:5,restraint_positions:1,current_vehicle_revision:3,retired:false,member_present:true,
  volunteering:'driving',license_attested:true,tier:'every_week',rest_switch:false,default_start_point:'different default',default_earliest_leave:'08:00'};
 const grant:HeldSqlSupplyGrant={scope,sunday:stored.sunday,localDate:'2026-10-16',scheduled:true,occurrenceRevision:1,numericInputVersion:2,freshAnswersFrom:null,databaseNow:t.database_now};
 const base:Row={...structuredClone(stored),occurrence_revision:1,input_version:2,occurrence_status:'scheduled',fresh_answers_from:null,timezone:'America/New_York',database_now:t.database_now,local_today:grant.localDate,
  context_tenant:ts.tenantId,context_actor:LEADER,isolation:'read committed',actor_role:'seats_app',login_role:'seats_app',profile_revision:3,account_state:'claimed',full_time_missionary:false,
  missionary_recorded_at:'2026-10-15T12:00:00Z',missionary_recorded_by:ts.driverId,member_active:true,membership_revision:'2',household_id:t.household_id,actual_household_revision:4,
  setup_updated_at:t.setup_updated_at,driving_vehicle_id:ts.vehicleId};
 const meta={revision:'1',source_ref:'explicit-fictional-qualified-source',qualification:'synthetic-fixture',recorded_at:'2026-10-15T15:00:00Z',effective_from:'2026-10-15T15:00:00Z',effective_to:'2026-10-19T15:00:00Z',revoked_at:null};
 const driver:Row={...meta,tenant_id:ts.tenantId,occurrence_id:ts.occurrenceId,driver_person_id:ts.driverId,history_revision:'explicit-accepted-synthetic-history-v1',occurrence_revision:1,profile_revision:3,household_revision:4,setup_updated_at:t.setup_updated_at,resting:false,served_workload:0,standing_leg_ids:[],two_cars_opt_in:false};
 const equipment:Row={...meta,vehicle_id:ts.vehicleId,physical_revision:3,restraint_positions:[{positionId:'rear-left',fits:['booster_seat']}],supported_needs:[]};
 const inventory:Row[]=stored.legs.map(leg=>({...meta,tenant_id:ts.tenantId,offer_id:OFFER,leg,vehicle_revision:3,offer_answered_at:stored.answered_at,provided_restraints:leg==='return'?['booster_seat']:[]}));
 const person:Row={...meta,person_id:CHILD,position:1,tenant_id:ts.tenantId,profile_revision:2,actual_profile_revision:2,car_seat_need:'none',household_id:t.household_id,household_revision:4,joined_on:'2020-01-01',left_on:null,restraint_state:'none',restraint_kind:null,restraint_supplied_by:null,seat_occupying_equipment:0,travel_needs:[]};
 delete person.recorded_at; // This real shared table has no recorded_at column.
 const people=[person];
 const legs:Row[]=tf.rows.map(r=>({leg:r.leg,timing_fact_id:r.fact_id,driver_kind:'driver',driver_id:ts.driverId,vehicle_kind:'vehicle',vehicle_id:ts.vehicleId,
  driver_from:r.reservation_from,driver_to:r.reservation_to,vehicle_from:r.reservation_from,vehicle_to:r.reservation_to,driver_half_open:true,vehicle_half_open:true,
  origin_place_id:r.origin_place_id,origin_place_revision:r.origin_place_revision,destination_place_id:r.destination_place_id,destination_place_revision:r.destination_place_revision,
  departure_at:r.departure_at,freshness_expires_at:r.freshness_expires_at,matrix_entries:r.matrix_entries}));
 for(const r of tf.rows)r.context_actor=LEADER;
 const consent:Row={state:'given',route:'self',recorded_by:ts.driverId,recorded_at:'2026-10-15T15:00:00Z'};
 let valid=true,hook:((phase:'query'|'access',sql?:string)=>void)|undefined;
 const calls:Array<{sql:string;params:readonly unknown[]}>=[],counts=new Map<string,number>();let lastRows:Row[]=[];
 const tx:Tx={async query<T extends Row>(sql:string,params:readonly unknown[]=[]){
  calls.push({sql,params:structuredClone(params)});counts.set(sql,(counts.get(sql)??0)+1);hook?.('query',sql);
  if(sql===SUPPLEMENT_BASE_SQL)lastRows=[base];
  else if(sql===SUPPLEMENT_DRIVER_SQL)lastRows=[driver];
  else if(sql===SUPPLEMENT_EQUIPMENT_SQL)lastRows=[equipment];
  else if(sql===SUPPLEMENT_INVENTORY_SQL)lastRows=inventory;
  else if(sql===SUPPLEMENT_PEOPLE_SQL)lastRows=people;
  else if(sql===SUPPLEMENT_LEGS_SQL)lastRows=legs;
  else if(sql===SUPPLEMENT_CONSENT_SQL)lastRows=[consent];
  else if(sql===STORED_FIXTURE_TIMING_SQL || sql.includes('/* supply:stored-fixture-timing */'))lastRows=tf.rows;
  else if(sql.includes('FROM contact_point'))lastRows=[{value:'+15555550199',state:'verified'}];
  else throw Error('unexpected SQL');return lastRows as T[];
 }};
 const access={scope,async assertCurrent(actual:Tx,s:typeof scope){assert.equal(actual,tx);assert.deepEqual(s,scope);assert.equal(valid,true,'revoked access');hook?.('access');}} as unknown as HeldPublicationSupplyAccess<Tx>;
 const options={fixtureRef,authorityRef,sourceRevision:1,matrixIdentity:storedTimingIdentity},reader=createStoredSupplySupplement(options);
 return {tf,ts,stored,grant,base,driver,equipment,inventory,person,people,legs,consent,tx,access,calls,counts,options,
  read:(g=grant,s=stored,t=tx,a=access)=>reader(g,s,t,a),invalidate:()=>{valid=false;},hook:(h:typeof hook)=>{hook=h;},get lastRows(){return lastRows;}};
}
test('stored supplement uses qualified explicit zero/false/none and preserves different leg inventories and declarations',async()=>{
 const f=fixture(),r=await f.read();assert.ok(r);assert.equal(r.servedWorkload,0);assert.equal(r.resting,false);assert.equal(r.twoCarsOptIn,false);
 assert.deepEqual(r.standingLegIds,[]);assert.deepEqual(r.providedRestraintsByLeg,{outbound:[],return:['booster_seat']});
 assert.deepEqual(r.rideAlongFactsByLeg.outbound!.map(p=>p.id),[CHILD]);assert.deepEqual(r.rideAlongFactsByLeg.return,[]);
 assert.equal(r.rideAlongs[0]!.restraint,null);assert.deepEqual(r.legs.return!.origin,{placeId:f.legs[1]!.destination_place_id,revision:f.legs[1]!.destination_place_revision});assert.equal(r.sourceRevisions.length,5);
 assert.equal(r.sourceRevisions.find(x=>x.kind==='physical_equipment')!.subjectId,f.stored.vehicle_id);
 assert.equal(JSON.stringify(r).includes('+15555550199'),false);assert.equal(f.calls.some(c=>/BEGIN|COMMIT|UPDATE|INSERT|set_config|FOR UPDATE/.test(c.sql)),false);
 assert.deepEqual(f.calls.find(c=>c.sql===SUPPLEMENT_EQUIPMENT_SQL)!.params,[f.stored.vehicle_id,f.base.database_now]);
 assert.deepEqual(f.calls.find(c=>c.sql===SUPPLEMENT_PEOPLE_SQL)!.params,[f.grant.scope.tenantId,[CHILD],f.base.database_now,f.grant.localDate]);
});
test('absent unknown malformed or unqualified projection/equipment/travel never defaults to usable facts',async()=>{
 for(const [section,key,value] of [
  ['driver','served_workload',null],['driver','resting',null],['driver','two_cars_opt_in',null],['driver','standing_leg_ids',null],['driver','history_revision',''],['driver','revision','01'],
  ['driver','qualification','guess'],['driver','source_ref',''],['driver','setup_updated_at','2026-10-15T12:01:00Z'],['driver','profile_revision',2],
  ['equipment','restraint_positions',null],['equipment','supported_needs',null],['equipment','physical_revision',2],
  ['person','restraint_state','unknown'],['person','seat_occupying_equipment',null],['person','travel_needs',null],['person','actual_profile_revision',3],
  ['person','household_id',LEADER],['person','car_seat_need','needed'],['person','restraint_kind','booster_seat']
 ] as const){const f=fixture();f[section][key]=value;assert.equal(await f.read(),null,`${section}:${key}`);}
});
test('missing ambiguous perleg or named person sources cannot borrow a common/other leg inventory',async()=>{
 for(const mode of ['missing-leg','duplicate-leg','null-inventory','wrong-offer','wrong-answer','missing-person','duplicate-person','wrong-order','wrong-declaration']){
  const f=fixture();if(mode==='missing-leg')f.inventory.pop();if(mode==='duplicate-leg')f.inventory[1]=structuredClone(f.inventory[0]!);
  if(mode==='null-inventory')f.inventory[0]!.provided_restraints=null;if(mode==='wrong-offer')f.inventory[0]!.offer_id=LEADER;
  if(mode==='wrong-answer')f.inventory[0]!.offer_answered_at='2026-10-15T16:01:00Z';if(mode==='missing-person')f.people.length=0;
  if(mode==='duplicate-person')f.people.push(structuredClone(f.person));if(mode==='wrong-order')f.person.position=2;
  if(mode==='wrong-declaration'){f.stored.occupancy.outbound!.person_ids=[LEADER];f.base.occupancy=structuredClone(f.stored.occupancy);}
  assert.equal(await f.read(),null,mode);
 }
});
test('null/foreign/wrongTx or revoked actual capability fails before usable source return',async()=>{
 const f=fixture();await assert.rejects(f.read(f.grant,f.stored,f.tx,null as unknown as typeof f.access),/capability/);assert.equal(f.calls.length,0);
 await assert.rejects(f.read(f.grant,f.stored,{} as Tx),/reference-equal/);assert.equal(f.calls.length,0);
 f.invalidate();await assert.rejects(f.read(),/revoked access/);assert.equal(f.calls.length,0);
 const a=fixture();a.hook((phase,sql)=>{if(phase==='query'&&sql===SUPPLEMENT_DRIVER_SQL)a.invalidate();});await assert.rejects(a.read(),/revoked access/);
});
test('held timing authorizes actual leader only via exact original capability, while self timing still denies leader',async()=>{
 const f=fixture();assert.equal(await f.tf.ports.timing(f.tx,f.ts),null);
 const read=createHeldStoredFixtureTimingReader(f.options);assert.ok(await read(f.tx,f.ts,f.access));
 await assert.rejects(read({} as Tx,f.ts,f.access),/reference-equal/);f.invalidate();await assert.rejects(read(f.tx,f.ts,f.access),/revoked access/);
});
test('current app LOGIN tenant profile setup household vehicle or offer drift returns unavailable',async()=>{
 for(const [key,value] of [['actor_role','postgres'],['login_role','postgres'],['context_tenant',LEADER],['context_actor',''],['input_version',3],['occurrence_revision',2],
  ['account_state','record'],['full_time_missionary',null],['member_active',false],['missionary_recorded_by',LEADER],['missionary_recorded_at','2026-10-17T00:00:00Z'],
  ['actual_household_revision',5],['driving_vehicle_id',LEADER],['status','withdrawn'],['vehicle_revision',4]] as const){const f=fixture();f.base[key]=value;assert.equal(await f.read(),null,key);}
});
test('future revoked expired editions and final-clock expiry deny even an initially current edition',async()=>{
 for(const section of ['driver','equipment','person'] as const)for(const [key,value] of [['effective_from','2026-10-17T00:00:00Z'],['effective_to','2026-10-16T15:00:00Z'],['revoked_at','2026-10-16T14:00:00Z']] as const){const f=fixture();f[section][key]=value;assert.equal(await f.read(),null,`${section}:${key}`);}
 const f=fixture();f.driver.recorded_at='2026-10-17T00:00:00Z';assert.equal(await f.read(),null);
 const a=fixture();a.driver.effective_to='2026-10-16T15:00:01Z';a.hook((phase,sql)=>{if(phase==='query'&&sql===SUPPLEMENT_BASE_SQL&&(a.counts.get(sql)??0)>1)a.base.database_now='2026-10-16T15:00:02Z';});assert.equal(await a.read(),null);
});
test('current STOP suppresses texts without revoking app YES and current unknown never proves SMS acceptance',async()=>{
 const f=fixture();f.consent.state='stopped';const r=await f.read();assert.ok(r);assert.equal(r.consent,'texts_stopped');assert.equal(f.stored.status,'confirmed');
 f.consent.state='disputed';assert.equal((await f.read())!.consent,'texts_stopped');f.consent.state='unknown';assert.equal(await f.read(),null);
});
test('exact saved timing fact and actual driver/vehicle reservation identity/coverage are required',async()=>{
 for(const [key,value] of [['timing_fact_id',null],['timing_fact_id',LEADER],['driver_kind','vehicle'],['driver_id',LEADER],['vehicle_id',LEADER],['driver_half_open',false],
  ['driver_from','2026-10-18T13:01:00Z'],['vehicle_to','2026-10-18T13:59:00Z'],['departure_at','2026-10-18T13:11:00Z']] as const){const f=fixture();f.legs[0]![key]=value;assert.equal(await f.read(),null,key);}
});
test('source edition changes and source SQL failures never replay or return partial supplement',async()=>{
 const f=fixture();f.hook((phase,sql)=>{if(phase==='query'&&sql===SUPPLEMENT_DRIVER_SQL&&(f.counts.get(sql)??0)>1)f.driver.revision='2';});assert.equal(await f.read(),null);
 const a=fixture();a.hook((phase,sql)=>{if(phase==='query'&&sql===SUPPLEMENT_EQUIPMENT_SQL)throw Error('source SQL unavailable');});await assert.rejects(a.read(),/SQL unavailable/);assert.equal(a.counts.get(SUPPLEMENT_EQUIPMENT_SQL),1);
});
test('caller and returned SQL JSON aliases are captured before following authority awaits',async()=>{
 const f=fixture(),g=structuredClone(f.grant),s=structuredClone(f.stored);let first=true;
 f.hook(phase=>{if(phase==='access'&&first){first=false;g.scope.tenantId=LEADER;s.legs.length=0;}});assert.ok(await f.read(g,s));
 const a=fixture();let mutate=false;a.hook((phase,sql)=>{if(phase==='query'&&sql===SUPPLEMENT_EQUIPMENT_SQL&&(a.counts.get(sql)??0)===2)mutate=true;
  if(phase==='access'&&mutate){mutate=false;(a.lastRows[0]!.restraint_positions as Row[])[0]!.positionId='mutated-after-query';}});
 const r=await a.read();assert.ok(r);assert.equal(r.vehicle.restraintPositions![0]!.positionId,'rear-left');
 a.equipment.supported_needs=['changed-after-return'];assert.deepEqual(r.vehicle.supportedNeeds,[]);
});
// Isolated exact-canonical dependency binding harness, never a product fixture.
export {fixture as storedSupplementFixture};

test('held event supplement resolves each leg against its own stored timing fact',async()=>{
 const f=fixture(), digest='a'.repeat(64);
 Object.assign(f.grant,{eventPreviewDigest:digest});
 for(const row of f.tf.rows)Object.assign(row,{kind:'one_off',event_preview_digest:digest});
 const valid=await f.read();
 assert.ok(valid?.legs.outbound && valid.legs.return);
 assert.ok(f.calls.some(c=>c.params[8]===digest));
 f.legs[1]!.timing_fact_id=f.legs[0]!.timing_fact_id;
 assert.equal(await f.read(),null);
});
