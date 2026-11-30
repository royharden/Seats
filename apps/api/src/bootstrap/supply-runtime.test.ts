/** Scripted Tx protocol regressions, not PostgreSQL/RLS/real-session proof. */
import assert from "node:assert/strict";
import test from "node:test";
import { authorizeCurrentPurpose } from "@seats/auth";
import type { Tx } from "@seats/db";
import { createRequestBoundSupplyFactory } from "./supply-runtime.ts";
import { storedTimingFixture, storedTimingScope, storedTimingIdentity, fixtureRef, authorityRef }
  from "../../../../packages/domain/supply/test/stored-fixture-ports.test.ts";
import { memberSessionRows } from "../../../../packages/domain/auth/test/member-session-fake.ts";

const tenant="10000000-0000-4000-8000-000000000001",person="20000000-0000-4000-8000-000000000001";
const occurrence="30000000-0000-4000-8000-000000000001",user="40000000-0000-4000-8000-000000000001",sessionId="50000000-0000-4000-8000-000000000001";
const offer="60000000-0000-4000-8000-000000000001",driverCommitmentId="70000000-0000-4000-8000-000000000001",vehicleCommitmentId="80000000-0000-4000-8000-000000000001";
const options={fixtureRef:"synthetic-test",authorityRef:"test-source-only",sourceRevision:1,
  matrixIdentity:{recordedMatrixDigest:()=>"unused",planningConfigRevision:()=>"unused"}};
async function fixture(useStoredTiming=false){
 const source=storedTimingFixture();
 const targetOccurrence=useStoredTiming?storedTimingScope.occurrenceId:occurrence;
 const log:string[]=[],state={live:true,member:true,leader:false,version:1,owns:true,sourceRead:false,
   failTiming:false,failOwnCustody:false,failCustody:false,failFinalAuthority:false,
   afterTiming:undefined as (()=>void|Promise<void>)|undefined,
   afterCustody:undefined as (()=>void|Promise<void>)|undefined};
 const tx={async query(sql:string,params:readonly unknown[]=[]){
  log.push(sql);
  if(sql.includes("seats_lock_current_authority")){
    if(state.failFinalAuthority && state.sourceRead)throw new Error("Synthetic final authority storage failure");
    return [{locked:true}];
  }
  { const member=memberSessionRows(sql,params,{principalId:person,now:"2026-10-17T12:00:00Z",sessionExpiresAt:"2099-01-01T00:00:00Z",live:state.live}); if(member)return member; }
  if(sql.includes("FROM identity_session"))return state.live&&params[0]===sessionId&&params[1]===user?[{id:sessionId,user_id:user,expires_at:"2099-01-01T00:00:00Z"}]:[];
  const capabilities=state.member?(state.leader?["member","super-leader"]:["member"]):[];
  if(sql.includes("seats_authorize"))return [{person_id:person,tenant_id:tenant,capabilities}];
  if(sql.includes("seats_set_context"))return [];
  if(sql.includes("membership_revision"))return [{capabilities,version:state.version,membership_revision:"1"}];
  if(sql.includes("SELECT occurrence_id::text FROM occurrence"))return [{occurrence_id:targetOccurrence}];
  if(sql.includes("supply:stored-fixture-timing")){
    if(state.failTiming)throw new Error("Synthetic timing SQL failure");
    state.sourceRead=true;await state.afterTiming?.();return useStoredTiming?source.rows:[];
  }
  if(sql.includes("supply-runtime:own-custody")){
    if(state.failOwnCustody)throw new Error("Synthetic own custody SQL failure");
    return state.owns?[{offer_id:offer}]:[];
  }
  if(sql.includes("driver_commitment_id::text")){
    if(state.failCustody)throw new Error("Synthetic custody SQL failure");
    state.sourceRead=true;await state.afterCustody?.();
    return [{driver_commitment_id:driverCommitmentId,vehicle_commitment_id:vehicleCommitmentId,published:true}];
  }
  throw new Error("Unexpected scripted query");
 }} as Tx;
 const session=Object.freeze({userId:user,sessionId});
 const grant=await authorizeCurrentPurpose(tx,session,{tenantId:tenant,purpose:"offer-own",occurrenceId:targetOccurrence});assert.ok(grant.ok);
 const context=Object.freeze({tx,session,actor:grant.actor,purpose:grant.grant});
 const factory=createRequestBoundSupplyFactory(useStoredTiming?{
   fixtureRef,authorityRef,sourceRevision:1,matrixIdentity:storedTimingIdentity}:options);
 return {tx,session,context,factory,state,log,source,custody:{...custody,occurrenceId:targetOccurrence}};
}
const custody={tenantId:tenant,occurrenceId:occurrence,offerId:offer,driverCommitmentId,vehicleCommitmentId};
test("genuine same-module request grant and exact Tx reach existing own-offer custody SQL",async()=>{
 const f=await fixture(),ports=await f.factory(f.context);
 assert.equal(await ports.publicationCustody(f.tx,custody),"published");
 assert.ok(f.log.some(sql=>sql.includes("supply-runtime:own-custody")));
 assert.ok(!f.log.some(sql=>/BEGIN|COMMIT|ROLLBACK|FOR UPDATE|pg_advisory/.test(sql)));
});
test("cloned or serialized purpose cannot become a source capability",async()=>{
 const f=await fixture();await assert.rejects(async()=>f.factory({...f.context,purpose:structuredClone(f.context.purpose)}),/authority unavailable/);
});
test("original session primitives must match genuine grant, not only same actor",async()=>{
 const f=await fixture();await assert.rejects(async()=>f.factory({...f.context,session:{...f.session,sessionId:offer}}),/authority unavailable/);
});
test("crossTx and foreign occurrence never reach protected custody SQL",async()=>{
 const f=await fixture(),ports=await f.factory(f.context);f.log.length=0;
 assert.equal(await ports.publicationCustody({query:f.tx.query} as Tx,custody),"unavailable");
 assert.equal(await ports.publicationCustody(f.tx,{...custody,occurrenceId:offer}),"unavailable");
 assert.equal(f.log.length,0);
});
test("another driver's offer cannot expose publication custody",async()=>{
 const f=await fixture(),ports=await f.factory(f.context);f.state.owns=false;f.log.length=0;
 assert.equal(await ports.publicationCustody(f.tx,custody),"unavailable");
 assert.ok(!f.log.some(sql=>sql.includes("driver_commitment_id::text")));
});
test("revoked original session holds even with prior genuine purpose object",async()=>{
 const f=await fixture(),ports=await f.factory(f.context);f.state.live=false;
 assert.equal(await ports.publicationCustody(f.tx,custody),"unavailable");
});
test("missing source facts use actual scoped timing query and hold; no timing defaults",async()=>{
 const f=await fixture(),ports=await f.factory(f.context);
 assert.equal(await ports.timing(f.tx,{tenantId:tenant,occurrenceId:occurrence,occurrenceRevision:1,inputVersion:0,driverId:person,vehicleId:offer,legs:["outbound"],startPoint:"Synthetic",earliestLeave:"08:00"}),null);
 assert.ok(f.log.some(sql=>sql.includes("supply:stored-fixture-timing")));
});
test("configuration without explicit canonical matrix functions is rejected",()=>{
 assert.throws(()=>createRequestBoundSupplyFactory({...options,matrixIdentity:null as unknown as typeof options.matrixIdentity}),/canonical matrix/);
});

test("actual factory accepts valid stored SQL facts as independent original-Tx leg windows",async()=>{
 const f=await fixture(true),ports=await f.factory(f.context);
 const value=await ports.timing(f.tx,structuredClone(storedTimingScope));assert.ok(value);
 assert.deepEqual(value.scope,storedTimingScope);
 assert.deepEqual(value.windows.map(w=>[w.leg,w.from,w.to]),[
  ["outbound","2026-10-18T13:00:00Z","2026-10-18T14:00:00Z"],
  ["return","2026-10-18T17:00:00Z","2026-10-18T18:00:00Z"]]);
 assert.equal(f.log.filter(sql=>sql.includes("supply:stored-fixture-timing")).length,1);
 assert.ok(value.windows.every(w=>w.recordedFact?.sourceRevision===1&&w.provenance.kind==="synthetic_fixture"));
});
for(const loss of ["session expiry","membership loss","authority revision"] as const){
 const revoke=(state:Awaited<ReturnType<typeof fixture>>["state"])=>{
  if(loss==="session expiry")state.live=false;
  if(loss==="membership loss")state.member=false;
  if(loss==="authority revision")state.version++;
 };
 test(`actual timing facts are suppressed after awaited read: ${loss}`,async()=>{
  const f=await fixture(true),ports=await f.factory(f.context);
  f.state.afterTiming=async()=>{await Promise.resolve();revoke(f.state);};
  assert.equal(await ports.timing(f.tx,structuredClone(storedTimingScope)),null);
  assert.ok(f.state.sourceRead);assert.equal(f.log.filter(sql=>sql.includes("supply:stored-fixture-timing")).length,1);
 });
 test(`actual published custody is suppressed after awaited read: ${loss}`,async()=>{
  const f=await fixture(true),ports=await f.factory(f.context);
  f.state.afterCustody=async()=>{await Promise.resolve();revoke(f.state);};
  assert.equal(await ports.publicationCustody(f.tx,f.custody),"unavailable");
  assert.ok(f.state.sourceRead);assert.equal(f.log.filter(sql=>sql.includes("driver_commitment_id::text")).length,1);
 });
}
for(const failure of ["timing","own custody","publication custody"] as const)test(`adapter SQL failure escapes for outer rollback: ${failure}`,async()=>{
 const f=await fixture(true),ports=await f.factory(f.context);
 if(failure==="timing")f.state.failTiming=true;
 if(failure==="own custody")f.state.failOwnCustody=true;
 if(failure==="publication custody")f.state.failCustody=true;
 await assert.rejects(async()=>failure==="timing"?ports.timing(f.tx,structuredClone(storedTimingScope)):ports.publicationCustody(f.tx,f.custody),
  failure==="publication custody"?/rollback required/:/SQL failure/);
 assert.equal(f.log.filter(sql=>sql.includes(failure==="timing"?"supply:stored-fixture-timing":failure==="own custody"?"supply-runtime:own-custody":"driver_commitment_id::text")).length,1);
});
for(const operation of ["timing","custody"] as const)test(`final authority storage failure cannot release ${operation} facts`,async()=>{
 const f=await fixture(true),ports=await f.factory(f.context);f.state.failFinalAuthority=true;
 await assert.rejects(async()=>operation==="timing"?ports.timing(f.tx,structuredClone(storedTimingScope)):ports.publicationCustody(f.tx,f.custody),/authority storage is unavailable/);
 assert.ok(f.state.sourceRead,"failure occurs only after the awaited source delivered usable facts");
});
for(const denial of ["foreign tenant","foreign driver","foreign occurrence","cross Tx"] as const)test(`valid timing source cannot bypass scope denial: ${denial}`,async()=>{
 const f=await fixture(true),ports=await f.factory(f.context),input=structuredClone(storedTimingScope);f.log.length=0;
 if(denial==="foreign tenant")input.tenantId=offer;
 if(denial==="foreign driver")input.driverId=offer;
 if(denial==="foreign occurrence")input.occurrenceId=offer;
 assert.equal(await ports.timing(denial==="cross Tx"?{query:f.tx.query} as Tx:f.tx,input),null);
 assert.equal(f.log.length,0,"scope denial happens before protected source or authority reads");
});
for(const purpose of ["request-own","calendar-read","publish-plan"] as const)test(`genuine ${purpose} grant cannot substitute for offer-own source authority`,async()=>{
 const f=await fixture(true);f.state.leader=purpose==="publish-plan";
 const grant=await authorizeCurrentPurpose(f.tx,f.session,{tenantId:tenant,purpose,occurrenceId:storedTimingScope.occurrenceId});assert.ok(grant.ok);
 f.log.length=0;await assert.rejects(async()=>f.factory({...f.context,actor:grant.actor,purpose:grant.grant}),/authority unavailable/);
 assert.equal(f.log.length,0);
});
