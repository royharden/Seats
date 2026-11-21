/** Actual stored provider composed with the actual timing normalizer. Scripted
 * PostgreSQL transport only. Numeric policy values below are fictional UNIT
 * fixtures, never a selected live community policy or provisioned configuration. */
import test from "node:test";
import assert from "node:assert/strict";
import {createSqlPublicationTimingPolicy,PUBLICATION_TIMING_POLICY_SQL,PUBLICATION_TIMING_POLICY_CLOCK_SQL,
 type QualifiedPublicationTimingPolicySelection} from "./publication-timing-policy.ts";
import {createSqlStoredAssignmentTiming,ASSIGNMENT_TIMING_SOURCE_SQL} from "./assignment-timing.ts";
import {CURRENT_DATABASE_CLOCK_SQL} from "./current-database-clock.ts";
import {recordedMatrixDigest,planningConfigRevision} from "../../../../packages/domain/dispatch/src/recorded-matrix-source.ts";
import type {PublicationTx,PersistedAssignment} from "../../../../packages/domain/dispatch/src/publication-sql.ts";
import type {PlanWrite} from "../../../../packages/domain/dispatch/src/sunday-publication.ts";

const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,"0")}`;
type Row=Record<string,unknown>;
function setup(){
 const tenant=id(1),occurrence=id(2),actor=id(3),proposal=id(4),planId=id(5),driver=id(6),request=id(7),rider=id(8);
 const matrix={matrixRevision:"fictional-edition",venuePlaceId:"venue",venuePlaceRevision:1,matrixProfile:"drive",
  matrixProvenance:"synthetic_external_estimate" as const,matrixEntries:[{from:{placeId:"origin",revision:1},to:{placeId:"venue",revision:1},
   profile:"drive",departureBucket:"2026-10-18T14",result:{provider:"geoapify" as const,profile:"drive",product_version:"fictional",
    coordinate_revision:1,departure_bucket:"2026-10-18T14",generated_at:"2026-10-15T10:00:00Z",freshness_expires_at:"2026-10-19T10:00:00Z",
    storage_policy_id:"fictional-unit-only",persistence_allowed:true,attribution:"Fictional estimate",result:{seconds:600,measured:false}}}]};
 const config=planningConfigRevision("raw-config",matrix),digest=recordedMatrixDigest(matrix);
 const assignments:PersistedAssignment[]=["outbound","return"].map((direction,i)=>({assignmentId:id(10+i),routeId:id(20+i),requestId:request,
  direction:direction as "outbound"|"return",driverId:driver,personIds:[rider]}));
 const plan:PlanWrite={tenantId:tenant,occurrenceId:occurrence,actorId:actor,proposalId:proposal,commandId:id(9),seed:3,
  revisions:{tenant:"8",input:"7",progress:"0",occurrence:"2",plan:"0",policy:"a".repeat(64),config},
  result:{inputVersion:"7",assignments:[],coveredLegIds:[],unmet:[],requests:[],objective:[],truncation:{enumerated:0,budget:5,truncated:false,omittedLegSets:0,cut:null},
   timedOut:false,budgetExhausted:null,stats:{candidates:0,feasible:0,localSearchMoves:0,evaluations:0,evaluationBudgetSpent:false,elapsedMs:0}},resources:[],
  routes:assignments.map(a=>({candidateId:a.routeId,offerId:`offer:${a.direction}`,driverId:driver,direction:a.direction,legIds:[`${request}:${a.direction}`],status:"feasible",
   denialDimensions:[],totalMinutes:10,baselineMinutes:8,addedMinutes:2,stopOffsets:[5],timingQuality:"exact"})),
  routeDetails:assignments.map(a=>({offerId:`offer:${a.direction}`,stops:[{placeId:"home",revision:1,offsetMinutes:5},
   {placeId:a.direction==="outbound"?"venue":"origin",revision:1,offsetMinutes:10}],occupants:[],legs:[{requestId:request,direction:a.direction,personIds:[rider]}]}))};
 const selection:QualifiedPublicationTimingPolicySelection={tenantId:tenant,occurrenceId:occurrence,policyRevision:"unit-timing1",
  sourceRef:"explicit fictional unit timing",authorityRef:"unit timing authority",qualification:"synthetic-fixture",configSourceRevision:"raw-config",
  configAuthorityRef:"unit config authority",matrixRevision:matrix.matrixRevision,matrixAuthorityRef:"unit matrix authority"};
 const auth={context_tenant:tenant,context_actor:actor,isolation:"read committed",actor_role:"seats_app",login_role:"seats_app"};
 const row:Row={...auth,tenant_id:tenant,occurrence_id:occurrence,source_input_version:"1",config_revision:"raw-config",config_authority_ref:selection.configAuthorityRef,
  policy_digest:"a".repeat(64),held:false,context_seed:3,matrix_revision:matrix.matrixRevision,matrix_authority_ref:selection.matrixAuthorityRef,matrix_digest:digest,
  venue_place_id:matrix.venuePlaceId,venue_place_revision:1,matrix_profile:"drive",matrix_entries:matrix.matrixEntries,matrix_provenance:matrix.matrixProvenance,
  timing_policy_revision:selection.policyRevision,timing_policy_source_ref:selection.sourceRef,timing_policy_authority_ref:selection.authorityRef,
  timing_policy_qualification:"synthetic-fixture",timing_ready_before_ms:"60000",timing_ready_after_ms:"60000",timing_validity_grace_ms:"123000",
  timing_effective_from:"2026-10-15T00:00:00Z",timing_effective_to:"2026-10-20T00:00:00Z",status:"scheduled",occurrence_revision:"2",
  input_version:"7",progress_version:"0",publication_revision:"1",tenant_version:"9",plan_id:planId,plan_revision:"1",published_by:actor,proposal_id:proposal,
  proposal_tenant_version:"8",proposal_input_version:"7",proposal_progress_version:"0",proposal_occurrence_revision:"2",previous_plan_revision:"0",
  proposal_policy_revision:"a".repeat(64),proposal_config_revision:config,proposal_seed:3,database_now:"2026-10-15T12:00:00.000100Z"};
 const source:Row={request_id:request,direction:"outbound",route_id:assignments[0]!.routeId,driver_person_id:driver,vehicle_id:id(30),offer_id:"offer",person_ids:[rider],
  place_id:"home",place_revision:1,offset_minutes:5,fact_id:id(31),source_revision:1,fixture_ref:"unit supply fixture",authority_ref:"unit supply authority",
  provenance_kind:"synthetic_fixture",provenance_ref:"explicit unit fixture",persistence_allowed:true,departure_at:"2026-10-18T14:00:00Z",
  reservation_from:"2026-10-18T13:45:00Z",reservation_to:"2026-10-18T14:30:00Z",return_minutes:5,buffer_minutes:5,
  generated_at:"2026-10-15T10:00:00Z",freshness_expires_at:"2026-10-19T10:00:00Z",source_input_version:1,occurrence_revision:2,
  config_revision:"raw-config",effective_config_revision:config,matrix_revision:matrix.matrixRevision,matrix_digest:digest,stored_matrix_digest:digest,
  matrix_entries:matrix.matrixEntries,matrix_profile:"drive",matrix_provenance:matrix.matrixProvenance,venue_place_id:"venue",venue_place_revision:1,
  actual_config_revision:"raw-config",timezone:"America/New_York",database_now:"2026-10-15T12:00:00Z",input_version:7,publication_revision:1,...auth};
 let policyReads=0,clockReads=0,queries=0,available=true,duplicate=false;
 let elapsedMicros=100;
 const fixtureClock=()=>`2026-10-15T12:00:00.${String(elapsedMicros).padStart(6,"0")}Z`;
 let lastSource=String(source.database_now),lastRow=String(row.database_now),lastClock="2026-10-15T12:00:00.000100Z";
 let beforePolicy=(_n:number)=>{},beforeSource=()=>{},beforeClock=(_n:number)=>{};
 const clock:Row={...auth,database_now:"2026-10-15T12:00:00.000100Z"};
 const tx:PublicationTx={async query<T extends Record<string,unknown>>(sql:string,args?:readonly unknown[]){
  queries++;
  elapsedMicros+=100;
  if(row.database_now===lastRow)row.database_now=lastRow=fixtureClock();
  if(source.database_now===lastSource)source.database_now=lastSource=fixtureClock();
  if(clock.database_now===lastClock)clock.database_now=lastClock=fixtureClock();
  if(sql===PUBLICATION_TIMING_POLICY_SQL){policyReads++;beforePolicy(policyReads);assert.deepEqual(args,[tenant,occurrence,proposal]);
   return structuredClone(available?(duplicate?[row,row]:[row]):[]) as T[];}
  if(sql===PUBLICATION_TIMING_POLICY_CLOCK_SQL){clockReads++;beforeClock(clockReads);return structuredClone([clock]) as T[];}
  if(sql===CURRENT_DATABASE_CLOCK_SQL)return [{current_database_time:fixtureClock()}] as unknown as T[];
  assert.equal(sql,ASSIGNMENT_TIMING_SOURCE_SQL);assert.deepEqual(args?.slice(0,3),[tenant,occurrence,planId]);beforeSource();
  const direction=args?.[3]===assignments[1]!.assignmentId?"return":"outbound";
  return [{...structuredClone(source),direction,route_id:assignments[direction==="return"?1:0]!.routeId,
   departure_at:direction==="return"?"2026-10-18T16:00:00Z":source.departure_at,
   reservation_from:direction==="return"?"2026-10-18T15:45:00Z":source.reservation_from,
   reservation_to:direction==="return"?"2026-10-18T16:30:00Z":source.reservation_to}] as unknown as T[];
 }};
 const policy=createSqlPublicationTimingPolicy(tx,selection);
 const read=createSqlStoredAssignmentTiming({fixtureRef:"unit supply fixture",authorityRef:"unit supply authority",sourceRevision:1,readPolicy:policy});
 return {row,clock,source,plan,tx,selection,policy,read,assignments,planId,
  get queries(){return queries;},get policyReads(){return policyReads;},get clockReads(){return clockReads;},
  set available(v:boolean){available=v;},set duplicate(v:boolean){duplicate=v;},set beforePolicy(v:(n:number)=>void){beforePolicy=v;},
  set beforeSource(v:()=>void){beforeSource=v;},set beforeClock(v:(n:number)=>void){beforeClock=v;}};
}
const normalize=(h:ReturnType<typeof setup>)=>h.read(h.tx,h.plan,h.planId,h.assignments);

test("actual provider and normalizer retain separate outbound and return promises with explicit unit policy",async()=>{
 const h=setup(),value=await normalize(h);assert.equal(value?.length,2);
 assert.equal(value![0]!.readyFromAt,"2026-10-18T14:04:00.000Z");assert.equal(value![0]!.readyUntilAt,"2026-10-18T14:06:00.000Z");
 assert.equal(value![1]!.readyFromAt,"2026-10-18T15:59:00.000Z");assert.equal(value![1]!.readyUntilAt,"2026-10-18T16:01:00.000Z");
 assert.equal(value![1]!.promisedLegEndAt,"2026-10-18T16:05:00.000Z");assert.equal(value![1]!.pickupOffsetMinutes,0);
 assert.equal(value![0]!.policySourceRef,h.selection.sourceRef);assert.equal(h.policyReads,4);assert.equal(h.clockReads,2);
 assert.notEqual(h.plan.revisions.config,h.row.config_revision,"effective matrix-bound config differs from raw source revision");
});

// what_bug_this_catches: a selected label or caller policy object was used as a
// substitute for a single current stored canonical context.
test("missing, duplicate and unqualified stored context cannot normalize",async()=>{
 for(const defect of ["absent","duplicate","foreign-selector","accepted-selector"]){const h=setup();
  if(defect==="absent")h.available=false;if(defect==="duplicate")h.duplicate=true;
  if(defect.endsWith("selector")){
   const selection={...h.selection,...(defect==="foreign-selector"?{sourceRef:"caller asserted authority"}:{qualification:"accepted-configuration"})};
   const read=createSqlPublicationTimingPolicy(h.tx,selection as QualifiedPublicationTimingPolicySelection);
   assert.equal(await read(h.tx,h.plan),null);continue;
  }
  assert.equal(await normalize(h),null,defect);
 }
});

for(const[field,value]of [
 ["tenant_id",id(90)],["occurrence_id",id(91)],["context_tenant",id(90)],["context_actor",id(91)],
 ["actor_role","postgres"],["login_role","owner"],["isolation","repeatable read"],["status","cancelled"],["held",true],
 ["tenant_version","8"],["proposal_tenant_version","9"],["input_version","8"],["proposal_input_version","8"],
 ["progress_version","1"],["proposal_progress_version","1"],["occurrence_revision","3"],["proposal_occurrence_revision","3"],
 ["previous_plan_revision","1"],["publication_revision","2"],["plan_revision","2"],["plan_id","bad"],["published_by",id(92)],
 ["proposal_id",id(93)],["proposal_seed",4],["context_seed",4],["source_input_version","8"],["policy_digest","foreign-policy"],
 ["proposal_policy_revision","foreign-policy"],["config_revision","foreign-raw"],["config_authority_ref","foreign"],
 ["matrix_revision","foreign"],["matrix_authority_ref","foreign"],["matrix_digest","f".repeat(64)],
 ["proposal_config_revision","f".repeat(64)],["matrix_provenance","provider_record"],["matrix_entries",[]],
 ["timing_policy_revision","foreign"],["timing_policy_source_ref","foreign"],["timing_policy_authority_ref","foreign"],
 ["timing_policy_qualification","accepted-configuration"],["timing_ready_before_ms",null],["timing_ready_after_ms","-1"],
 ["timing_validity_grace_ms","9007199254740992"],["timing_ready_before_ms","1.5"],["timing_effective_from","infinity"],
 ["timing_effective_to","2026-10-15T12:00:00Z"],["timing_effective_from","2026-10-21T00:00:00Z"]
]as const){test(`actual normalizer refuses stored defect ${field}=${JSON.stringify(value)}`,async()=>{
 const h=setup();h.row[field]=value;assert.equal(await normalize(h),null);
});}

test("zero or unsafe total ready width holds without inventing a margin",async()=>{
 for(const[before,after]of [["0","0"],["9007199254740991","1"]]){const h=setup();h.row.timing_ready_before_ms=before;h.row.timing_ready_after_ms=after;
  assert.equal(await normalize(h),null);}
});

test("whole return leg and explicit grace must fit stored policy interval",async()=>{
 const short=setup();short.row.timing_effective_to="2026-10-18T16:07:02.999Z";assert.equal(await normalize(short),null);
 const exact=setup();exact.row.timing_effective_to="2026-10-18T16:07:03Z";assert.equal((await normalize(exact))?.length,2);
});

test("changed context across either provider read or normalizer source await holds",async()=>{
 const during=setup();during.beforePolicy=n=>{if(n===2)during.row.timing_validity_grace_ms="123001";};assert.equal(await normalize(during),null);
 const later=setup();later.beforeSource=()=>{later.row.timing_ready_after_ms="60001";};assert.equal(await normalize(later),null);
});

test("actual matrix bytes and effective hash cannot be replaced by a caller raw config revision",async()=>{
 const raw=setup();raw.plan.revisions.config="raw-config";assert.equal(await normalize(raw),null);assert.equal(raw.queries,0);
 const forged=setup();const cells=structuredClone(forged.row.matrix_entries) as typeof forged.source.matrix_entries;
 const changed=cells as {result:{freshness_expires_at:string}}[];changed[0]!.result.freshness_expires_at="2026-10-15T12:00:00Z";
 forged.row.matrix_entries=changed;assert.equal(await normalize(forged),null);
});

test("a once-current matrix expires at the final precise provider clock",async()=>{
 const h=setup();h.clock.database_now="2026-10-19T10:00:00Z";assert.equal(await normalize(h),null);
});

// what_bug_this_catches: millisecond truncation or an earlier successful policy
// read hid an intra-transaction clock regression / expiry across async work.
test("full microsecond row/final/prior-read clocks reject regressions",async()=>{
 const row=setup();row.beforePolicy=n=>{if(n===2)row.row.database_now="2026-10-15T12:00:00.000099Z";};assert.equal(await normalize(row),null);
 const final=setup();final.clock.database_now="2026-10-15T12:00:00.000099Z";assert.equal(await normalize(final),null);
 const prior=setup();prior.beforePolicy=n=>{if(n===3)prior.row.database_now="2026-10-15T12:00:00.000099Z";};assert.equal(await normalize(prior),null);
 const expires=setup();expires.beforeClock=()=>{expires.clock.database_now="2026-10-20T00:00:00Z";};assert.equal(await normalize(expires),null);
});

test("final clock must retain the same actual actor and transaction role",async()=>{
 for(const[field,value]of [["context_actor",id(90)],["context_tenant",id(90)],["actor_role","owner"],["login_role","postgres"],["isolation","serializable"]]){
  const h=setup();h.clock[field!]=value;assert.equal(await normalize(h),null);}
});

test("captured Tx and server selection cannot be substituted after construction",async()=>{
 const h=setup();Object.assign(h.selection,{sourceRef:"mutated caller",configSourceRevision:"mutated"});
 assert.ok(await h.policy(h.tx,h.plan));assert.notEqual(h.row.config_revision,h.selection.configSourceRevision);
 const foreign:PublicationTx={async query(){throw Error("foreign Tx queried");}};const before=h.queries;
 assert.equal(await h.policy(foreign,h.plan),null);assert.equal(h.queries,before);
});

test("query method is captured before awaits and submitted scalar changes do not retarget SQL",async()=>{
 const h=setup();h.beforePolicy=n=>{if(n===1){h.tx.query=async()=>{throw Error("replacement query invoked");};h.plan.actorId=id(90);h.plan.revisions.input="8";}};
 const policy=await h.policy(h.tx,h.plan);assert.equal(policy?.revision,"unit-timing1");assert.equal(h.policyReads,2);
});

test("real provider and normalizer both retain original transport across policy awaits and repeated final read",async()=>{
 const h=setup();let replacements=0;
 h.beforePolicy=n=>{if(n===1)h.tx.query=async()=>{replacements++;throw Error("replacement transport invoked");};};
 assert.equal((await normalize(h))?.length,2);assert.equal((await normalize(h))?.length,2);
 assert.equal(replacements,0);assert.equal(h.policyReads,8);assert.equal(h.clockReads,4);
});

for(const rejectedClock of ["invalid","2026-10-15T12:00:02.000000Z"])test(`failed-context final observation ${rejectedClock} remains in original Tx history`,async()=>{
 // what_bug_this_catches: context rejection short-circuits the actual observed final clock and permits an invalid/lower retry.
 const h=setup(),actor=h.clock.context_actor;h.clock.context_actor=id(90);h.clock.database_now=rejectedClock;
 assert.equal(await h.policy(h.tx,h.plan),null);
 h.clock.context_actor=actor;h.row.database_now="2026-10-15T12:00:01.000000Z";h.clock.database_now="2026-10-15T12:00:01.000001Z";
 assert.equal(await h.policy(h.tx,h.plan),null);
});

test("transport errors escape as failures instead of absent policy",async()=>{
 const h=setup(),failed:PublicationTx={async query(){throw Error("database transport failed");}};
 const policy=createSqlPublicationTimingPolicy(failed,h.selection);await assert.rejects(policy(failed,h.plan),/database transport failed/);
});

// what_bug_this_catches: FOR SHARE made a nominal DATA SELECT require UPDATE
// privileges on canonical context/matrix/proposal tables with SELECT-only grants.
// This is a source-ACL compatibility contract, not actual PostgreSQL execution.
test("SELECT-only policy DATA query reads current lineage without privilege escalation",()=>{
 assert.match(PUBLICATION_TIMING_POLICY_SQL,/JOIN public\.dispatch_plan p/);
 assert.match(PUBLICATION_TIMING_POLICY_SQL,/p\.plan_revision=o\.publication_revision/);
 assert.doesNotMatch(PUBLICATION_TIMING_POLICY_SQL,/FOR\s+(?:NO\s+KEY\s+UPDATE|UPDATE|SHARE|KEY\s+SHARE)/i);
 assert.doesNotMatch(PUBLICATION_TIMING_POLICY_SQL,/SELECT\s+\*|\b(?:INSERT|UPDATE|DELETE|GRANT|SET ROLE)\b/);
 assert.match(PUBLICATION_TIMING_POLICY_SQL,/c\.source_input_version::text/);
});
import {databaseClockHistoryFailed,observeDatabaseClockBatch} from "./current-database-clock.ts";


// what_bug_this_catches: policy construction must not execute query accessors,
// Proxy traps or inherited transports before the normalizer can deny custody.
for(const mode of ["accessor","inherited","proxy-query","proxy-tx","missing","nonfunction"] as const){
 test(`policy construction safely denies ${mode} transport and keeps denial sticky`,async()=>{
  const h=setup(),original=h.tx.query;let effects=0;let actual=h.tx;
  if(mode==="accessor")Object.defineProperty(h.tx,"query",{configurable:true,get(){effects++;return original;}});
  if(mode==="inherited"){delete (h.tx as Partial<PublicationTx>).query;Object.setPrototypeOf(h.tx,{query:original});}
  if(mode==="proxy-query")h.tx.query=new Proxy(original,{get(target,key,receiver){effects++;return Reflect.get(target,key,receiver);},apply(){effects++;return Promise.resolve([]);}});
  if(mode==="proxy-tx")actual=new Proxy(h.tx,{get(target,key,receiver){effects++;return Reflect.get(target,key,receiver);},getOwnPropertyDescriptor(target,key){effects++;return Reflect.getOwnPropertyDescriptor(target,key);}});
  if(mode==="missing")delete (h.tx as Partial<PublicationTx>).query;
  if(mode==="nonfunction")Object.defineProperty(h.tx,"query",{value:42,configurable:true});
  const read=createSqlPublicationTimingPolicy(actual,h.selection);
  assert.equal(effects,0);assert.equal(await read(actual,h.plan),null);
  assert.equal(h.queries,0);assert.equal(databaseClockHistoryFailed(actual),true);
  Object.setPrototypeOf(h.tx,Object.prototype);Object.defineProperty(h.tx,"query",{value:original,writable:true,configurable:true});
  assert.equal(await createSqlPublicationTimingPolicy(actual,h.selection)(actual,h.plan),null);
  assert.equal(effects,0);assert.equal(h.queries,0);
  const independent=setup();assert.ok(await independent.policy(independent.tx,independent.plan));
 });
}

// what_bug_this_catches: .bind/.call/.apply properties on an own DATA function
// can execute code; capturing safely must preserve the receiver and old method.
test("policy invokes original DATA method intrinsically despite hostile function properties",async()=>{
 const h=setup(),wire=h.tx.query;let effects=0,calls=0,replacements=0;
 const original:PublicationTx["query"]=function<T extends Row>(this:PublicationTx,sql:string,args?:readonly unknown[]){
  assert.equal(this,h.tx);calls++;return Reflect.apply(wire,this,[sql,args]) as Promise<T[]>;
 };
 for(const key of ["bind","call","apply"])Object.defineProperty(original,key,{get(){effects++;throw Error(`hostile ${key}`);}});
 h.tx.query=original;const read=createSqlPublicationTimingPolicy(h.tx,h.selection);
 assert.ok(await read(h.tx,h.plan));
 h.tx.query=async()=>{replacements++;throw Error("replacement must not run");};
 assert.ok(await read(h.tx,h.plan));assert.equal(calls,6);assert.equal(effects,0);assert.equal(replacements,0);
});

// what_bug_this_catches: a cached policy queried SQL before noticing an already
// poisoned shared history; denial must stop entry, without resetting history.
test("policy shared-history failure stops SQL before a repeated read",async()=>{
 const h=setup();assert.ok(await h.policy(h.tx,h.plan));const before=h.queries;
 observeDatabaseClockBatch(h.tx,[]);
 assert.equal(await h.policy(h.tx,h.plan),null);assert.equal(h.queries,before);
});
