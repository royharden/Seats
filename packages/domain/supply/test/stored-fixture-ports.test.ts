/** Scripted SQL + real canonical matrix parser. No PostgreSQL/role/RLS proof. */
import test from "node:test";
import assert from "node:assert/strict";
import type { Tx } from "@seats/db";
import { canonicalDigest } from "@seats/shared";
import type { MatrixEntry } from "../../../geo/src/matrix.ts";
import { createStoredFixtureSupplyPorts,STORED_FIXTURE_TIMING_SQL,type SupplyRecordedMatrixSource } from "../src/stored-fixture-ports.ts";
import type { TimingScope } from "../src/offers.ts";
import { tenant,actorId,vehicle,occurrence } from "./offer-fixture.ts";

const scope:TimingScope={tenantId:tenant,occurrenceId:occurrence,occurrenceRevision:1,inputVersion:2,
 driverId:actorId,vehicleId:vehicle,legs:["outbound","return"],startPoint:"Synthetic Riverside origin",earliestLeave:"09:00"};
const fixtureRef="T6-explicit-fictional-sunday-v1",authorityRef="T6-disposable-authority-record";
const home={placeId:"fictional-home",revision:1},venue={placeId:"fictional-venue",revision:2};
function cells():MatrixEntry[]{return (["outbound","return"] as const).map(leg=>{
 const bucket=leg==="outbound"?"2026-10-18T13":"2026-10-18T17";
 return {from:leg==="outbound"?home:venue,to:leg==="outbound"?venue:home,profile:"drive",departureBucket:bucket,
 result:{provider:"geoapify",product_version:"fictional-explicit-matrix-v1",coordinate_revision:1,profile:"drive",departure_bucket:bucket,
 generated_at:"2026-10-15T15:00:00Z",freshness_expires_at:"2026-10-19T15:00:00Z",storage_policy_id:"fictional-only-storage",persistence_allowed:true,
 attribution:"Explicit fictional estimate; no provider request executed",result:{seconds:1200,measured:true}}};});}
// Unit protocol stub only: not an implementation of D48's canonical schemas.
// A separate source-contract execution binds the exact frozen D48 exports.
const protocolIdentity={recordedMatrixDigest:(source:SupplyRecordedMatrixSource)=>canonicalDigest({testOnlyRecordedSource:source}),
 planningConfigRevision:(configRevision:string,source:SupplyRecordedMatrixSource)=>canonicalDigest({testOnlyConfig:configRevision,source})};
function matrixSource(r:{actual_matrix_revision:string;venue_place_id:string;venue_place_revision:number;matrix_profile:string;matrix_entries:MatrixEntry[];matrix_provenance:string}):SupplyRecordedMatrixSource {
 return {matrixRevision:r.actual_matrix_revision,venuePlaceId:r.venue_place_id,venuePlaceRevision:r.venue_place_revision,matrixProfile:r.matrix_profile,
 matrixEntries:r.matrix_entries,matrixProvenance:r.matrix_provenance as SupplyRecordedMatrixSource['matrixProvenance']};
}
function row(leg:"outbound"|"return"){
 const origin=leg==="outbound"?home:venue,destination=leg==="outbound"?venue:home;
 const r={tenant_id:tenant,occurrence_id:occurrence,driver_person_id:actorId,vehicle_id:vehicle,leg,
 fact_id:leg==="outbound"?"90000000-0000-4000-8000-000000000001":"90000000-0000-4000-8000-000000000002",
 fixture_ref:fixtureRef,authority_ref:authorityRef,source_revision:1,occurrence_revision:1,source_input_version:2,matrix_digest:"",
 config_revision:"fictional-config-v1",actual_config_revision:"fictional-config-v1",context_source_input_version:2,config_authority_ref:"fixture-config-authority",actual_config_authority_ref:"fixture-config-authority",effective_config_revision:"",
 matrix_revision:"fictional-matrix-v1",actual_matrix_revision:"fictional-matrix-v1",recorded_matrix_digest:"",matrix_source_authority_ref:"fixture-matrix-authority",actual_matrix_authority_ref:"fixture-matrix-authority",actual_revision:1,actual_input_version:2,
 occurrence_date:"2026-10-18",timezone:"America/New_York",status:"scheduled",kind:"sunday",held:false,matrix_provenance:"synthetic_external_estimate",
 context_tenant:tenant,context_actor:actorId,actor_role:"seats_app",login_role:"seats_app",isolation:"read committed",
 household_revision:4,actual_household_revision:4,household_id:"60000000-0000-4000-8000-000000000001",actual_household_id:"60000000-0000-4000-8000-000000000001",
 vehicle_revision:3,actual_vehicle_revision:3,setup_updated_at:"2026-10-15T12:00:00Z",actual_setup_updated_at:"2026-10-15T12:00:00Z",
 start_point:scope.startPoint,earliest_leave:scope.earliestLeave,departure_date:"2026-10-18",departure_local:leg==="outbound"?"09:10:00":"13:10:00",
 origin_place_id:origin.placeId,origin_place_revision:origin.revision,destination_place_id:destination.placeId,destination_place_revision:destination.revision,
 venue_place_id:venue.placeId,venue_place_revision:venue.revision,matrix_profile:"drive",matrix_entries:cells(),
 departure_at:leg==="outbound"?"2026-10-18T13:10:00Z":"2026-10-18T17:10:00Z",
 reservation_from:leg==="outbound"?"2026-10-18T13:00:00Z":"2026-10-18T17:00:00Z",
 reservation_to:leg==="outbound"?"2026-10-18T14:00:00Z":"2026-10-18T18:00:00Z",
 approach_minutes:10,return_minutes:20,buffer_minutes:5,provenance_kind:"synthetic_fixture",provenance_ref:"declared-scenario-interval-v1",persistence_allowed:true,
 generated_at:"2026-10-15T15:00:00Z",freshness_expires_at:"2026-10-19T15:00:00Z",database_now:"2026-10-16T15:00:00Z"};
 r.matrix_digest=protocolIdentity.recordedMatrixDigest(matrixSource(r));r.recorded_matrix_digest=r.matrix_digest;
 r.effective_config_revision=protocolIdentity.planningConfigRevision(r.actual_config_revision,matrixSource(r));return r;
}
function fixture(){
 const rows=[row("outbound"),row("return")];const calls:Array<{sql:string;params:readonly unknown[]}>=[];
 const tx:Tx={async query<T extends Record<string,unknown>>(sql:string,params:readonly unknown[]=[]){calls.push({sql,params});return rows as unknown as T[];}};
 const custodyCalls:unknown[]=[];
 const custody=async(...args:unknown[])=>{custodyCalls.push(args);return "unpublished" as const;};
 const ports=createStoredFixtureSupplyPorts({fixtureRef,authorityRef,sourceRevision:1,publicationCustody:custody,matrixIdentity:protocolIdentity});
 return {rows,calls,tx,ports,custody,custodyCalls,read:(s=scope)=>ports.timing(tx,s)};
}
test("stored synthetic timing reads exact real SQL fact/context/setup tuple and canonical matrix, no inferred interval",async()=>{
 const f=fixture(),r=await f.read();assert.ok(r);assert.deepEqual(r.scope,scope);
 assert.deepEqual(r.windows.map(w=>[w.leg,w.from,w.to]),[["outbound","2026-10-18T13:00:00Z","2026-10-18T14:00:00Z"],["return","2026-10-18T17:00:00Z","2026-10-18T18:00:00Z"]]);
 assert.equal(f.calls.length,1);assert.equal(f.calls[0]!.sql,STORED_FIXTURE_TIMING_SQL);
 assert.deepEqual(f.calls[0]!.params,[tenant,occurrence,actorId,vehicle,["outbound","return"],fixtureRef,authorityRef,1]);
 assert.ok(r.windows.every(w=>w.provenance.kind==="synthetic_fixture" && w.provenance.persistenceAllowed));
 assert.equal(f.ports.publicationCustody,f.custody,"use supplied reviewed D48 export; no parallel custody truth");
});
test("missing/partial/ambiguous stored fact rows never synthesize zero or a fixed full-day interval",async()=>{
 for(const mode of ["none","partial","duplicate"]){const f=fixture();
  if(mode==="none")f.rows.length=0;if(mode==="partial")f.rows.pop();if(mode==="duplicate")f.rows[1]=structuredClone(f.rows[0]!);
  assert.equal(await f.read(),null);
 }
});
test("foreign actor/ward, non-app LOGIN and wrong isolation cannot use stored timing",async()=>{
 const changes=[{context_tenant:vehicle},{context_actor:vehicle},{tenant_id:vehicle},{driver_person_id:vehicle},{vehicle_id:actorId},
  {actor_role:"postgres"},{login_role:"postgres"},{isolation:"repeatable read"}];
 for(const change of changes){const f=fixture();Object.assign(f.rows[0]!,change);assert.equal(await f.read(),null,JSON.stringify(change));}
});
test("current occurrence/config/physical setup/household drift holds without repinning any row",async()=>{
 const changes=[{actual_matrix_revision:"changed"},{recorded_matrix_digest:"different"},{actual_matrix_authority_ref:"other"},{actual_config_authority_ref:"other"},{effective_config_revision:"different"},{actual_revision:2},{actual_input_version:3},{source_input_version:3},{actual_config_revision:"changed"},{vehicle_revision:2},
  {actual_household_revision:5},{actual_household_id:vehicle},{actual_setup_updated_at:"2026-10-15T12:01:00Z"},{status:"cancelled"},{kind:"one_off"},{held:true}];
 for(const change of changes){const f=fixture();Object.assign(f.rows[0]!,change);assert.equal(await f.read(),null,JSON.stringify(change));}
});
test("aggregate input advance from unrelated demand preserves unchanged geometry/source identity",async()=>{
 const f=fixture();for(const r of f.rows)r.actual_input_version=7;
 const result=await f.read({...scope,inputVersion:7});assert.ok(result);assert.equal(result.scope.inputVersion,7);
 assert.ok(f.rows.every(r=>r.source_input_version===2 && r.context_source_input_version===2),"no old fact/context repin");
});
test("changed recorded matrix cells or provenance invalidate stable matrix identity",async()=>{
 for(const change of ["duration","origin","profile","provenance"]){const f=fixture(),r=f.rows[0]!;
  if(change==="duration")r.matrix_entries[0]!.result.result.seconds=1800;if(change==="origin")r.matrix_entries[0]!.from={...home,revision:2};
  if(change==="profile")r.matrix_profile="bike";if(change==="provenance")r.matrix_entries[0]!.result.attribution="changed source";
  assert.equal(await f.read(),null);
 }
});
test("stale/future/unpersistable/non-synthetic timing and wrong fixture/source authority are held",async()=>{
 const changes=[{freshness_expires_at:"2026-10-16T15:00:00Z"},{generated_at:"2026-10-17T00:00:00Z"},{persistence_allowed:false},
  {provenance_kind:"provider_estimate"},{matrix_provenance:"provider_record"},{fixture_ref:"different"},{authority_ref:"different"},{source_revision:2}];
 for(const change of changes){const f=fixture();Object.assign(f.rows[0]!,change);assert.equal(await f.read(),null,JSON.stringify(change));}
});
test("wrong start/departure/origin/venue bindings and zoneless instants are held",async()=>{
 const changes=[{start_point:"other origin"},{earliest_leave:"10:00"},{departure_local:"08:59:00"},{departure_date:"2026-10-19"},
  {venue_place_revision:99},{destination_place_id:"other venue"},{reservation_from:"2026-10-18T13:00:00"}];
 for(const change of changes){const f=fixture();Object.assign(f.rows[0]!,change);assert.equal(await f.read(),null,JSON.stringify(change));}
});
test("interval must include actual matrix leg plus explicit approach/return/buffers",async()=>{
 for(const change of [{reservation_from:"2026-10-18T13:05:00Z"},{reservation_to:"2026-10-18T13:50:00Z"},{buffer_minutes:20},{return_minutes:-1}]){
  const f=fixture();Object.assign(f.rows[0]!,change);assert.equal(await f.read(),null,JSON.stringify(change));
 }
});
test("provider permissions and exact current departure cell remain required even with a matching new digest",async()=>{
 for(const mode of ["google","not-persistable","stale-cell","different-hour","unmeasured-zero"]){const f=fixture(),r=f.rows[0]!;
  if(mode==="google")r.matrix_entries[0]!.result.provider="google";
  if(mode==="not-persistable")r.matrix_entries[0]!.result.persistence_allowed=false;
  if(mode==="stale-cell")r.matrix_entries[0]!.result.freshness_expires_at="2026-10-15T16:00:00Z";
  if(mode==="different-hour"){r.matrix_entries[0]!.departureBucket="2026-10-18T12";r.matrix_entries[0]!.result.departure_bucket="2026-10-18T12";}
  if(mode==="unmeasured-zero"){r.matrix_entries[0]!.result.result.seconds=0;r.matrix_entries[0]!.result.result.measured=false;}
  r.matrix_digest=protocolIdentity.recordedMatrixDigest(matrixSource(r));r.recorded_matrix_digest=r.matrix_digest;
  r.effective_config_revision=protocolIdentity.planningConfigRevision(r.actual_config_revision,matrixSource(r));assert.equal(await f.read(),null,mode);
 }
});
test("every bound matrix cell requires valid non-future generation against the current database clock",async()=>{
 for(const [index,generated] of [[0,"2026-10-17T15:00:00Z"],[1,"2026-10-17T15:00:00Z"],
  [0,"invalid-date"],[0,"2026-10-15T15:00:00"],[0,"2026-02-31T15:00:00Z"]] as const){
  const f=fixture(),r=f.rows[0]!;r.matrix_entries[index]!.result.generated_at=generated;
  r.matrix_digest=protocolIdentity.recordedMatrixDigest(matrixSource(r));r.recorded_matrix_digest=r.matrix_digest;
  r.effective_config_revision=protocolIdentity.planningConfigRevision(r.actual_config_revision,matrixSource(r));
  assert.equal(await f.read(),null,`cell${index}:${generated}`);
 }
});
test("SQL errors propagate rollback requirement, never become empty/current facts or retry",async()=>{
 const f=fixture();let calls=0;
 const tx:Tx={async query(){calls++;throw new Error("Synthetic SQL unavailable");}};
 await assert.rejects(f.ports.timing(tx,scope),/SQL unavailable/);assert.equal(calls,1);
});
test("scope/options and SQL rows are captured into owned primitives before later caller mutation",async()=>{
 const f=fixture(),input={...scope,legs:[...scope.legs]};
 const tx:Tx={async query<T extends Record<string,unknown>>(){input.driverId=vehicle;input.legs.length=0;return f.rows as unknown as T[];}};
 const result=await f.ports.timing(tx,input);assert.ok(result);assert.equal(result.scope.driverId,actorId);assert.equal(result.scope.legs.length,2);
 f.rows[0]!.reservation_from="2030-01-01T00:00:00Z";f.rows[0]!.provenance_ref="mutated";
 assert.equal(result.windows[0]!.from,"2026-10-18T13:00:00Z");assert.ok(!result.windows[0]!.provenance.reference.endsWith("mutated"));
});

// Named source-contract fixture for isolated exact-canonical binding checks.
export { fixture as storedTimingFixture, scope as storedTimingScope, matrixSource as storedTimingMatrixSource, protocolIdentity as storedTimingIdentity, fixtureRef, authorityRef };

test("event trip timing requires the accepted preview, event timezone and matching venue revision",async()=>{
 const f=fixture(),eventScope={...scope,eventPreviewDigest:"a".repeat(64)};
 for(const row of f.rows)Object.assign(row,{kind:"one_off",event_preview_digest:eventScope.eventPreviewDigest});
 const result=await f.read(eventScope);
 assert.ok(result);assert.equal(result.windows.length,2);
 const query=f.calls[0]!;
 assert.equal(query.params[8],eventScope.eventPreviewDigest);
 assert.match(query.sql,/e\.preview_digest=\$9/);
 assert.match(query.sql,/f\.departure_at AT TIME ZONE e\.timezone/);
 assert.match(query.sql,/mx\.venue_place_revision=e\.destination_revision/);
 Object.assign(f.rows[0]!,{event_preview_digest:"b".repeat(64)});
 assert.equal(await f.read(eventScope),null);
 assert.equal(await f.read(scope),null);
});
