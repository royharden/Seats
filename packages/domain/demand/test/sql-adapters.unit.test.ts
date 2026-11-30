/** Scripted Tx tests: adapter behavior/query parameters, NOT real SQL/RLS evidence. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Tx } from "@seats/db";
import { createSqlConfirmedDemandPorts, storedInputVersion, type DemandSqlDependencies } from "../src/matching-demand-sql.ts";
import { createConfirmedDemandReader } from "../src/matching-demand.ts";
import { readOwnStoredRequestStatus, type StoredRequestDependencies } from "../src/stored-request-status.ts";
import { readOwnRequestIndex } from "../src/own-request-index.ts";
const tenant="a4000000-0000-4000-8000-000000000001",occurrence="a4000000-0000-4000-8000-000000000002";
const request="a4000000-0000-4000-8000-000000000003",actor="a4000000-0000-4000-8000-000000000004",adult="a4000000-0000-4000-8000-000000000005";
const scope={tenantId:tenant,occurrenceId:occurrence,inputVersion:"7"};
function fixture(){
  const row={input_version:7,revision:2,local_date:"2026-10-11",start_local:"11:00",status:"scheduled",kind:"sunday" as "sunday"|"one_off"|null,
    fresh_answers_from:null as Date|null,timezone:"America/New_York",request_id:request,version:3,
    occurrence_id:occurrence,occurrence_revision:2,address_line:"Fictional booked pickup"};
  let denied=false,revoke=false,changed=false,calls=0;
  let legs=[{leg:"outbound",intent:"required",state:"assigned"},{leg:"return",intent:"required",state:"unmet"}];
  const answers=[{person_id:adult,value:"no",answered_by:adult,received_at:new Date("2026-10-10T14:00Z"),recorded_seq:"1"},
    {person_id:adult,value:"yes",answered_by:actor,received_at:new Date("2026-10-10T14:01Z"),recorded_seq:"2"}];
  const queries:{sql:string;params:readonly unknown[]}[]=[];
  const tx:Tx={async query<T extends Record<string,unknown>>(sql:string,params:readonly unknown[]=[]){
    queries.push({sql,params});let rows:unknown[];
    if(sql.includes("FROM occurrence o"))rows=denied?[]:[row];
    else if(sql.includes("FROM one_off_event"))rows=[row];
    else if(sql.includes("FROM pickup_snapshot"))rows=[{snapshot_id:"booked",person_id:actor,address_line:row.address_line,source:"profile",source_revision:1}];
    else if(sql.includes("SELECT r.request_id"))rows=denied?[]:[row];
    else if(sql.includes("SELECT r.version"))rows=[{...row,version:changed?4:3}];
    else if(sql.includes("FROM request_person"))rows=[{person_id:actor,display_name:"Requester",subject_present:true},{person_id:adult,display_name:"Adult",subject_present:true}];
    else if(sql.includes("FROM request_answer"))rows=answers;
    else if(sql.includes("FROM request_leg"))rows=legs;
    else throw Error("unexpected query");return rows as T[];
  }};
  const deps:DemandSqlDependencies={currentAuthority:async()=>denied?null:{actorId:actor,revision:"session-1"},
    riderFacts:async()=>new Map(),placeForBookedSnapshot:async(_g,_t,s)=>{assert.equal(s.addressLine,"Fictional booked pickup");return{available:true,place:{placeId:"booked",revision:1}};},
    speakerFlag:async()=>null,standingReview:async()=>null};
  const statusDeps:StoredRequestDependencies={currentPrincipal:async()=>{calls++;return denied||(revoke&&calls>1)?null:{tenantId:tenant,actorId:actor,revision:"session-1"};},
    currentRiderFacts:async()=>new Map([[actor,{isChild:false,authorized:true}],[adult,{isChild:false,authorized:true}]]),withLeaders:async()=>null};
  return{row,tx,deps,statusDeps,queries,deny:()=>{denied=true;},revoke:()=>{revoke=true;},change:()=>{changed=true;},
    setLegs:(l:typeof legs)=>{legs=l;}};
}

test("own index discovers actual current-owned request using the existing status authority reader", async () => {
  const f = fixture();
  assert.deepEqual(await readOwnRequestIndex(f.tx, occurrence, f.statusDeps), { kind: "ready", requestIds: [request], openRequestIds: [request] });
  assert.deepEqual(f.queries[0]!.params, [tenant, occurrence, actor]);
  assert.match(f.queries[0]!.sql, /r.requested_by=\$3::uuid/); assert.match(f.queries[0]!.sql, /current_setting\('seats.actor_id'/);
  assert.ok(f.queries.some(q => q.sql.includes("FROM request_person")), "list IDs do not bypass current subject authority");
});
test("own index keeps a withdrawn request listed but not open; one remaining required leg keeps it open", async () => {
  const withdrawn = fixture(); withdrawn.setLegs([{ leg: "outbound", intent: "required", state: "cancelled" }, { leg: "return", intent: "required", state: "cancelled" }]);
  assert.deepEqual(await readOwnRequestIndex(withdrawn.tx, occurrence, withdrawn.statusDeps), { kind: "ready", requestIds: [request], openRequestIds: [] });
  const half = fixture(); half.setLegs([{ leg: "outbound", intent: "required", state: "cancelled" }, { leg: "return", intent: "required", state: "unmet" }]);
  assert.deepEqual(await readOwnRequestIndex(half.tx, occurrence, half.statusDeps), { kind: "ready", requestIds: [request], openRequestIds: [request] });
});
test("own index cannot turn former guardian, changed request, missing schema or lost current principal into an empty success", async () => {
  const former = fixture(); former.statusDeps.currentRiderFacts = async () => new Map([[actor, { isChild: false, authorized: true }], [adult, { isChild: false, authorized: false }]]);
  assert.deepEqual(await readOwnRequestIndex(former.tx, occurrence, former.statusDeps), { kind: "neutral" });
  const changed = fixture(); changed.change(); assert.deepEqual(await readOwnRequestIndex(changed.tx, occurrence, changed.statusDeps), { kind: "unavailable" });
  const missing: Tx = { query: async () => { throw Error("private schema diagnostic"); } };
  assert.deepEqual(await readOwnRequestIndex(missing, occurrence, fixture().statusDeps), { kind: "unavailable" });
  const revoked = fixture(); revoked.revoke(); assert.deepEqual(await readOwnRequestIndex(revoked.tx, occurrence, revoked.statusDeps), { kind: "neutral" });
});
test("own index authorized empty still rechecks current principal; invalid question does no SQL", async () => {
  let reads = 0, principals = 0;
  const tx: Tx = { query: async () => { reads++; return []; } }, deps = fixture().statusDeps;
  deps.currentPrincipal = async () => ++principals === 1 ? { tenantId: tenant, actorId: actor, revision: "s1" } : null;
  assert.deepEqual(await readOwnRequestIndex(tx, occurrence, deps), { kind: "neutral" }); assert.equal(reads, 1);
  assert.deepEqual(await readOwnRequestIndex(tx, "invalid", deps), { kind: "neutral" }); assert.equal(reads, 1);
  assert.deepEqual(await readOwnRequestIndex(tx, occurrence, fixture().statusDeps), { kind: "ready", requestIds: [], openRequestIds: [] });
});
test("canonical integer version rejects strings, negatives and unsafe/lossy numbers",()=>{
  assert.equal(storedInputVersion(0),"0");assert.equal(storedInputVersion(7),"7");
  for(const v of ["7",-1,NaN,Infinity,1.5,Number.MAX_SAFE_INTEGER+1])assert.throws(()=>storedInputVersion(v));
});
test("current Eastern clock and special-Sunday revision are bound to snapshot",async()=>{
  const f=fixture(),p=createSqlConfirmedDemandPorts(f.deps);const a=await p.currentSnapshot(scope,f.tx);
  assert.equal(a?.resolveCutoff.toISOString(),"2026-10-11T12:30:00.000Z");f.row.start_local="13:00";f.row.revision++;
  const b=await p.currentSnapshot(scope,f.tx);assert.equal(b?.resolveCutoff.toISOString(),"2026-10-11T14:30:00.000Z");
  assert.notEqual(a?.authorityRevision,b?.authorityRevision);assert.deepEqual(f.queries[0]!.params,[tenant,occurrence,actor]);
  assert.match(f.queries[0]!.sql,/current_setting\('seats.actor_id'/);assert.match(f.queries[0]!.sql,/current_setting\('seats.tenant_id'/);
});
test("DST uses stored timezone, never a fixed offset",async()=>{
  const f=fixture();f.row.local_date="2026-11-01";
  assert.equal((await createSqlConfirmedDemandPorts(f.deps).currentSnapshot(scope,f.tx))?.resolveCutoff.toISOString(),"2026-11-01T13:30:00.000Z");
});
test("non-Sunday matching uses explicit event publication/timezone instead of Sunday cutoff",async()=>{
  const f=fixture();f.row.local_date="2026-10-15";f.row.start_local="18:00";
  Object.assign(f.row,{kind:"one_off",event_timezone:"America/New_York",publish_at:new Date("2026-10-15T19:00:00Z"),preview_digest:"reviewed-event-preview"});
  const grant=await createSqlConfirmedDemandPorts(f.deps).currentSnapshot(scope,f.tx);
  assert.equal(grant?.resolveCutoff.toISOString(),"2026-10-15T19:00:00.000Z");
});
test("event metadata absence never falls back to ward timezone or Sunday rules",async()=>{
  const f=fixture();Object.assign(f.row,{kind:"one_off",event_timezone:null,publish_at:null,preview_digest:null});
  assert.equal(await createSqlConfirmedDemandPorts(f.deps).currentSnapshot(scope,f.tx),null);
});
test("ordinary Sunday snapshot survives missing unnumbered one-off relation",async()=>{
 const f=fixture();const tx:Tx={query:async(sql,params)=>{
  if(/\bone_off_event\b/.test(sql))throw Error("relation one_off_event does not exist");
  return f.tx.query(sql,params);
 }};
 const grant=await createSqlConfirmedDemandPorts(f.deps).currentSnapshot(scope,tx);
 assert.equal(grant?.resolveCutoff.toISOString(),"2026-10-11T12:30:00.000Z");
 assert.equal(f.queries.length,1);assert.doesNotMatch(f.queries[0]!.sql,/one_off_event/);
});
test("one-off metadata relation failure stays unavailable, not an ordinary Sunday fallback",async()=>{
 const f=fixture();f.row.kind="one_off";f.row.local_date="2026-10-15";
 const tx:Tx={query:async(sql,params)=>{
  if(/\bone_off_event\b/.test(sql))throw Error("private relation diagnostic");
  return f.tx.query(sql,params);
 }};
 const result=await createConfirmedDemandReader(createSqlConfirmedDemandPorts(f.deps)).confirmedLegsForMatching(scope,tx);
 assert.deepEqual(result,{ok:false,reason:"unavailable"});assert.doesNotMatch(JSON.stringify(result),/private|12:30/);
});
test("present unknown occurrence kind is denied, not assigned Sunday timing",async()=>{
 const f=fixture();f.row.kind=null;assert.equal(await createSqlConfirmedDemandPorts(f.deps).currentSnapshot(scope,f.tx),null);
});
test("missing stored occurrence kind denies without borrowing Sunday timing",async()=>{
 const f=fixture();Reflect.deleteProperty(f.row,"kind");
 assert.equal(await createSqlConfirmedDemandPorts(f.deps).currentSnapshot(scope,f.tx),null);
 assert.equal(f.queries.length,1);assert.doesNotMatch(f.queries[0]!.sql,/one_off_event/);
});
test("current authority absence denies before SQL",async()=>{
  const f=fixture();f.deny();assert.equal(await createSqlConfirmedDemandPorts(f.deps).currentSnapshot(scope,f.tx),null);assert.equal(f.queries.length,0);
});
test("actual stored input version is compared, not echoed",async()=>{
  const f=fixture();f.row.input_version=8;
  assert.deepEqual(await createConfirmedDemandReader(createSqlConfirmedDemandPorts(f.deps)).confirmedLegsForMatching(scope,f.tx),{ok:false,reason:"stale_snapshot"});
});
test("booked pickup query is tenant-scoped and never reads current profile",async()=>{
  const f=fixture(),p=createSqlConfirmedDemandPorts(f.deps),g=await p.currentSnapshot(scope,f.tx);assert.ok(g);
  assert.deepEqual(await p.bookedPlace(g,f.tx,"booked"),{available:true,place:{placeId:"booked",revision:1}});
  assert.deepEqual(f.queries.at(-1)!.params,[tenant,"booked"]);assert.doesNotMatch(f.queries.at(-1)!.sql,/people_profile|home_address/);
});
test("stored partial return and adult own NO survive later household YES",async()=>{
  const f=fixture(),r=await readOwnStoredRequestStatus(f.tx,request,f.statusDeps);assert.equal(r.kind,"ready");if(r.kind!=="ready")return;
  assert.deepEqual(r.view.legs.map(l=>[l.leg,l.state,l.words]),[["outbound","assigned","assigned"],["return","unmet",null]]);
  assert.equal(r.view.riders.find(p=>p.personId===adult)?.answer,"no");assert.equal(r.view.pickup.addressLine,"Fictional booked pickup");
  assert.equal(r.view.inputVersion,"7");assert.match(f.queries[0]!.sql,/r.requested_by=\$3::uuid/);assert.deepEqual(f.queries[0]!.params,[tenant,request,actor]);
});
test("changed Sunday is displayed; restored freshness invalidates old answers",async()=>{
  const f=fixture();f.row.revision=3;f.row.start_local="13:00";f.row.fresh_answers_from=new Date("2026-10-10T15:00Z");
  const r=await readOwnStoredRequestStatus(f.tx,request,f.statusDeps);assert.equal(r.kind,"ready");if(r.kind!=="ready")return;
  assert.equal(r.view.occurrence.changedSinceRequest,true);assert.equal(r.view.occurrence.start,"13:00");assert.equal(r.view.riders.find(p=>p.personId===adult)?.answer,null);
  assert.equal(r.view.legs[0]!.words,null,"old assignment cannot claim current arrangement after meeting revision");
});
test("denied and mid-read revoked authority release no pickup",async()=>{
  const f=fixture();f.deny();assert.deepEqual(await readOwnStoredRequestStatus(f.tx,request,f.statusDeps),{kind:"neutral"});assert.equal(f.queries.length,0);
  const r=fixture();r.revoke();assert.deepEqual(await readOwnStoredRequestStatus(r.tx,request,r.statusDeps),{kind:"neutral"});
});
test("stale request version and changed multi-query snapshot are unavailable",async()=>{
  const f=fixture();assert.deepEqual(await readOwnStoredRequestStatus(f.tx,request,f.statusDeps,2),{kind:"unavailable"});
  const c=fixture();c.change();assert.deepEqual(await readOwnStoredRequestStatus(c.tx,request,c.statusDeps),{kind:"unavailable"});
});
test("unknown age or duplicate/missing directional state does not become ready",async()=>{
  const f=fixture();f.statusDeps.currentRiderFacts=async()=>new Map();assert.deepEqual(await readOwnStoredRequestStatus(f.tx,request,f.statusDeps),{kind:"unavailable"});
  const b=fixture();b.setLegs([{leg:"outbound",intent:"required",state:"assigned"},{leg:"outbound",intent:"required",state:"unmet"}]);
  assert.deepEqual(await readOwnStoredRequestStatus(b.tx,request,b.statusDeps),{kind:"unavailable"});
});
test("adapter errors leak no SQL/address",async()=>{
  const f=fixture();f.statusDeps.currentRiderFacts=async()=>{throw Error("private address SQL");};assert.deepEqual(await readOwnStoredRequestStatus(f.tx,request,f.statusDeps),{kind:"unavailable"});
});
test("former requester cannot keep household/guardian access merely through old request",async()=>{
  const f=fixture();f.statusDeps.currentRiderFacts=async()=>new Map([[actor,{isChild:false,authorized:true}],[adult,{isChild:false,authorized:false}]]);
  assert.deepEqual(await readOwnStoredRequestStatus(f.tx,request,f.statusDeps),{kind:"neutral"});
});

test("stored status keeps the complete authorized profile-backed party without requiring subject account membership", async () => {
  const f = fixture();
  const result = await readOwnStoredRequestStatus(f.tx, request, f.statusDeps);
  assert.equal(result.kind, "ready"); if (result.kind !== "ready") return;
  assert.deepEqual(result.view.riders.map(p => p.personId), [actor, adult]);
  const query = f.queries.find(q => q.sql.includes("FROM request_person"))!;
  assert.match(query.sql, /LEFT JOIN people_profile/); assert.doesNotMatch(query.sql, /JOIN membership/);
  assert.match(f.queries[0]!.sql, /JOIN membership m/, "current requester principal membership remains distinct");
});
test("missing or merged named subject holds status and own index instead of silently shrinking the party", async () => {
  const f = fixture();
  const tx: Tx = { query: async (sql, params) => {
    if (sql.includes("FROM request_person")) return [{ person_id: actor, display_name: "Requester", subject_present: true },
      { person_id: adult, display_name: "Unclaimed dependent", subject_present: false }] as never;
    return f.tx.query(sql, params);
  } };
  assert.deepEqual(await readOwnStoredRequestStatus(tx, request, f.statusDeps), { kind: "unavailable" });
  assert.deepEqual(await readOwnRequestIndex(tx, occurrence, f.statusDeps), { kind: "unavailable" });
});
