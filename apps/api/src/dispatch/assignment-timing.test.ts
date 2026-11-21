/** Actual normalizer/canonical matrix identity, scripted SQL rows only. */
import test from "node:test";
import assert from "node:assert/strict";
import { createSqlStoredAssignmentTiming, ASSIGNMENT_TIMING_SOURCE_SQL } from "./assignment-timing.ts";
import { CURRENT_DATABASE_CLOCK_SQL, databaseClockHistoryFailed } from "./current-database-clock.ts";
import { recordedMatrixDigest, planningConfigRevision, type RecordedMatrixSource } from "../../../../packages/domain/dispatch/src/recorded-matrix-source.ts";
import type { PlanWrite } from "../../../../packages/domain/dispatch/src/sunday-publication.ts";
import type { PersistedAssignment, PublicationTx } from "../../../../packages/domain/dispatch/src/publication-sql.ts";
import type { PublicationTimingPolicy } from "../../../../packages/domain/dispatch/src/assignment-timing.ts";
function setup() {
 const source={matrixRevision:"edition1",venuePlaceId:"venue",venuePlaceRevision:1,matrixProfile:"drive",matrixProvenance:"synthetic_external_estimate" as const,
  matrixEntries:[{from:{placeId:"origin",revision:1},to:{placeId:"venue",revision:1},profile:"drive",departureBucket:"2026-10-18T14",
   result:{provider:"geoapify" as const,profile:"drive",product_version:"fictional",coordinate_revision:1,departure_bucket:"2026-10-18T14",
    generated_at:"2026-10-15T10:00:00Z",freshness_expires_at:"2026-10-19T10:00:00Z",storage_policy_id:"fictional-fixture-only",persistence_allowed:true,
    attribution:"Fictional estimate",result:{seconds:600,measured:false}}}]};
 const config=planningConfigRevision("cfg1",source),digest=recordedMatrixDigest(source);
 const assignments:PersistedAssignment[]=["outbound","return"].map(direction=>({assignmentId:`assignment-${direction}`,routeId:`route-${direction}`,requestId:"request",
  direction:direction as "outbound"|"return",driverId:"driver",personIds:["rider"]}));
 const plan:PlanWrite={tenantId:"ward",occurrenceId:"occ",commandId:"command",actorId:"leader",proposalId:"proposal",seed:3,
  revisions:{tenant:"8",input:"7",progress:"0",policy:"policy",config,occurrence:"2",plan:"0"},
  result:{inputVersion:"7",assignments:[],coveredLegIds:[],unmet:[],requests:[],objective:[],truncation:{enumerated:0,budget:5,truncated:false,omittedLegSets:0,cut:null},
   timedOut:false,budgetExhausted:null,stats:{candidates:0,feasible:0,localSearchMoves:0,evaluations:0,evaluationBudgetSpent:false,elapsedMs:0}},resources:[],
  routes:assignments.map(a=>({candidateId:a.routeId,offerId:`offer:${a.direction}`,driverId:"driver",direction:a.direction,legIds:[`request:${a.direction}`],status:"feasible",
   denialDimensions:[],totalMinutes:10,baselineMinutes:8,addedMinutes:2,stopOffsets:[5],timingQuality:"exact"})),
  routeDetails:assignments.map(a=>({offerId:`offer:${a.direction}`,stops:[{placeId:"home",revision:1,offsetMinutes:5},{placeId:a.direction==="outbound"?"venue":"origin",revision:1,offsetMinutes:10}],
   occupants:[],legs:[{requestId:"request",direction:a.direction,personIds:["rider"]}]}))};
 const row:Record<string,unknown>={request_id:"request",direction:"outbound",route_id:"route-outbound",driver_person_id:"driver",vehicle_id:"car",offer_id:"offer",person_ids:["rider"],
  place_id:"home",place_revision:1,offset_minutes:5,fact_id:"exact-fact",source_revision:1,fixture_ref:"Riverside fictional",authority_ref:"authorized synthetic source",
  provenance_kind:"synthetic_fixture",provenance_ref:"explicit fixture",persistence_allowed:true,departure_at:"2026-10-18T14:00:00Z",
  reservation_from:"2026-10-18T13:45:00Z",reservation_to:"2026-10-18T14:30:00Z",return_minutes:5,buffer_minutes:5,
  generated_at:"2026-10-15T10:00:00Z",freshness_expires_at:"2026-10-19T10:00:00Z",source_input_version:1,occurrence_revision:2,
  config_revision:"cfg1",effective_config_revision:config,matrix_revision:source.matrixRevision,matrix_digest:digest,stored_matrix_digest:digest,
  matrix_entries:source.matrixEntries,matrix_profile:source.matrixProfile,matrix_provenance:source.matrixProvenance,venue_place_id:"venue",venue_place_revision:1,
  actual_config_revision:"cfg1",timezone:"America/New_York",database_now:"2026-10-15T12:00:00Z",input_version:7,publication_revision:1,
  context_tenant:"ward",context_actor:"leader",isolation:"read committed"};
 const policy:PublicationTimingPolicy={revision:"policy1",sourceRef:"fixture window and expiry",qualification:"synthetic-fixture",readyWindowBeforeMs:60000,
  readyWindowAfterMs:60000,graceAfterFinalPromisedLegMs:123000,effectiveFrom:"2026-10-15T00:00:00Z",effectiveTo:"2026-10-20T00:00:00Z"};
 let available=true,policyReads=0,onQuery=()=>{},onPolicy=()=>{};
 let now="2026-10-15T12:00:00Z",clockRows:unknown[]|undefined;
 const tx:PublicationTx={async query<T extends Record<string,unknown>>(sql:string,params?:readonly unknown[]){
  if(sql===CURRENT_DATABASE_CLOCK_SQL)return structuredClone(clockRows??[{current_database_time:now}]) as T[];
  assert.equal(sql,ASSIGNMENT_TIMING_SOURCE_SQL);
  assert.deepEqual(params?.slice(0,3),["ward","occ","plan"]);onQuery();const direction=String(params?.[3]).endsWith("return")?"return":"outbound";
  const rows: unknown[] = available?[{...structuredClone(row),direction,route_id:`route-${direction}`,departure_at:direction==="return"?"2026-10-18T16:00:00Z":row.departure_at,
   reservation_from:direction==="return"?"2026-10-18T15:45:00Z":row.reservation_from,reservation_to:direction==="return"?"2026-10-18T16:30:00Z":row.reservation_to}]:[];return rows as T[];}};
 const read=createSqlStoredAssignmentTiming({fixtureRef:"Riverside fictional",authorityRef:"authorized synthetic source",sourceRevision:1,
  readPolicy:async(actualTx)=>{assert.equal(actualTx,tx,"policy must receive the actual original Tx");policyReads++;onPolicy();return structuredClone(policy);}});
 return {row,policy,read,tx,plan,assignments,get policyReads(){return policyReads;},set available(v:boolean){available=v;},set onQuery(v:()=>void){onQuery=v;},
  set onPolicy(v:()=>void){onPolicy=v;},set now(v:string){now=v;},set clockRows(v:unknown[]){clockRows=v;}};
}
test("actual explicit anchor normalizes outbound pickup and return venue pickup separately",async()=>{
 const h=setup();const result=await h.read(h.tx,h.plan,"plan",h.assignments);assert.equal(result?.length,2);
 assert.equal(result![0]!.readyFromAt,"2026-10-18T14:04:00.000Z");assert.equal(result![0]!.readyUntilAt,"2026-10-18T14:06:00.000Z");
 assert.equal(result![1]!.readyFromAt,"2026-10-18T15:59:00.000Z");assert.equal(result![1]!.readyUntilAt,"2026-10-18T16:01:00.000Z");
 assert.equal(result![1]!.promisedLegEndAt,"2026-10-18T16:05:00.000Z");assert.equal(result![1]!.pickupOffsetMinutes,0);
 assert.equal(result![0]!.departureAt,"2026-10-18T14:00:00.000Z","reservation starts13:45 and is not the clock anchor");
 assert.notEqual(result![0]!.projectionRevision,result![1]!.projectionRevision);assert.equal(h.policyReads,2);
});
test("legacy missing linked fact cannot borrow a resource interval or fixed readywindow",async()=>{
 const h=setup();h.available=false;assert.equal(await h.read(h.tx,h.plan,"plan",h.assignments),null);
});
test("scope/source/member/stop substitution cannot normalize another subject promise",async()=>{
 for(const[field,value]of [["context_actor","driver"],["context_tenant","other"],["input_version",8],["source_input_version",8],["occurrence_revision",3],
  ["person_ids",["foreign"]],["offset_minutes",6],["place_revision",2],["matrix_digest","f".repeat(64)],["fixture_ref","unowned"],["provenance_kind","production"]]as const){
  const h=setup();h.row[field]=value;assert.equal(await h.read(h.tx,h.plan,"plan",h.assignments),null,field);
 }
});
test("expired or changed policy and short actual reservation hold, without default margins",async()=>{
 for(const defect of ["expired","changed","longmargin","shortreservation"]as const){const h=setup();
  if(defect==="expired")h.policy.effectiveTo="2026-10-15T12:00:00Z";
  if(defect==="changed")h.onQuery=()=>{h.policy.revision="policy2";};
  if(defect==="longmargin")h.policy.readyWindowAfterMs=600000;
  if(defect==="shortreservation")h.row.reservation_to="2026-10-18T14:11:00Z";
  assert.equal(await h.read(h.tx,h.plan,"plan",h.assignments),null,defect);
 }
});

// what_bug_this_catches: a later policy/assignment await can outlive a source
// that was current at its own earlier SQL observation. One final clock must
// govern every selected source, including persisted matrix cells.
for(const source of ["timing","matrix","policy"] as const){
 test(`later source work cannot retain expired ${source} evidence`,async()=>{
  const h=setup();
  if(source==="timing")h.row.freshness_expires_at="2026-10-15T12:00:01Z";
  if(source==="matrix"){
   const entries=structuredClone(h.row.matrix_entries) as RecordedMatrixSource["matrixEntries"];
   entries[0]!.result.freshness_expires_at="2026-10-15T12:00:01Z";
   h.row.matrix_entries=entries;
   const matrix={matrixRevision:String(h.row.matrix_revision),venuePlaceId:String(h.row.venue_place_id),venuePlaceRevision:Number(h.row.venue_place_revision),
    matrixProfile:String(h.row.matrix_profile),matrixEntries:entries,matrixProvenance:"synthetic_external_estimate" as const};
   h.row.matrix_digest=h.row.stored_matrix_digest=recordedMatrixDigest(matrix);
   h.row.effective_config_revision=h.plan.revisions.config=planningConfigRevision("cfg1",matrix);
  }
  if(source==="policy")h.policy.effectiveTo="2026-10-18T16:08:00Z";
  h.onPolicy=()=>{if(h.policyReads===2)h.now=source==="policy"?"2026-10-18T16:08:00Z":"2026-10-15T12:00:01Z";};
  assert.equal(await h.read(h.tx,h.plan,"plan",h.assignments),null,source);
 });
}

// what_bug_this_catches: a policy current today was accepted for a later promise
// outside its qualified interval, or grace was silently dropped to fit expiry.
test("policy must cover the whole last promised leg plus explicit grace",async()=>{
 const short=setup();short.policy.effectiveTo="2026-10-18T16:07:02.999Z";
 assert.equal(await short.read(short.tx,short.plan,"plan",short.assignments),null);
 const exact=setup();exact.policy.effectiveTo="2026-10-18T16:07:03Z";
 const value=await exact.read(exact.tx,exact.plan,"plan",exact.assignments);
 assert.equal(value?.length,2);assert.equal(value![1]!.promisedLegEndAt,"2026-10-18T16:05:00.000Z");
 assert.equal(exact.policy.graceAfterFinalPromisedLegMs,123000);
});

test("missing, ambiguous or regressing final database clock holds timing normalization",async()=>{
 for(const rows of [[],[{current_database_time:"2026-10-15T11:59:59Z"}],
  [{current_database_time:"2026-10-15T12:00:00Z"},{current_database_time:"2026-10-15T12:00:00Z"}]]){
  const h=setup();h.clockRows=rows;assert.equal(await h.read(h.tx,h.plan,"plan",h.assignments),null);
 }
});

// what_bug_this_catches: late tx.query lookups could divert a real normalizer's
// source or clock after a policy/source await or on the final publication read.
for(const stage of ["initial-policy","source","final-policy","between-reads"] as const){
 test(`captured transport survives replacement at ${stage}`,async()=>{
  const h=setup();let replacements=0;
  const replace=()=>{h.tx.query=async()=>{replacements++;throw Error("replacement transport invoked");};};
  if(stage==="initial-policy")h.onPolicy=()=>{if(h.policyReads===1)replace();};
  if(stage==="source")h.onQuery=replace;
  if(stage==="final-policy")h.onPolicy=()=>{if(h.policyReads===2)replace();};
  assert.equal((await h.read(h.tx,h.plan,"plan",h.assignments))?.length,2);
  if(stage==="between-reads")replace();
  assert.equal((await h.read(h.tx,h.plan,"plan",h.assignments))?.length,2);
  assert.equal(replacements,0);
 });
}

// what_bug_this_catches: a raw tx.query read executed accessor getters, contrary
// to the own-DATA custody contract in current-query-custody.test.ts.
test("accessor query transport is denied without executing the getter and poisons original history",async()=>{
 const h=setup(),original=h.tx.query;let lookups=0,calls=0;
 const receiver=function<T extends Record<string,unknown>>(this:PublicationTx,sql:string,args?:readonly unknown[]){
  calls++;return original<T>(sql,args);
 };
 Object.defineProperty(h.tx,"query",{configurable:true,get(){lookups++;return receiver;}});
 assert.equal(await h.read(h.tx,h.plan,"plan",h.assignments),null);
 assert.equal(lookups,0);assert.equal(calls,0);assert.equal(h.policyReads,0);
 assert.equal(databaseClockHistoryFailed(h.tx),true);
 // Restoring an own DATA method never clears the shared original-Tx failure.
 Object.defineProperty(h.tx,"query",{value:original,writable:true,configurable:true});
 assert.equal(await h.read(h.tx,h.plan,"plan",h.assignments),null);
 assert.equal(lookups,0);assert.equal(calls,0);
});

test("own DATA query is captured once and bound to the original receiver across repeated reads",async()=>{
 const h=setup(),original=h.tx.query;let calls=0;
 h.tx.query=async function<T extends Record<string,unknown>>(this:PublicationTx,sql:string,args?:readonly unknown[]){
  assert.equal(this,h.tx);calls++;return original<T>(sql,args);
 };
 assert.equal((await h.read(h.tx,h.plan,"plan",h.assignments))?.length,2);
 assert.equal((await h.read(h.tx,h.plan,"plan",h.assignments))?.length,2);
 assert.equal(calls,6);assert.equal(databaseClockHistoryFailed(h.tx),false);
});
