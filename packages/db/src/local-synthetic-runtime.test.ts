import {test} from "node:test";
import assert from "node:assert/strict";
import {attestLocalSyntheticRuntime,allowsLocalSyntheticSource,observeLocalSyntheticSource,
 type LocalSyntheticOwnerProfile} from "./local-synthetic-runtime.ts";
const target={database:"seats_t6_0208_scratch_fresh",databaseOid:"16389",systemIdentifier:"7697015834803978278",login:"seats_app" as const};
const scope={tenantId:"d4501200-0000-4000-8000-000000000001",fixtureRef:"disposable-synthetic-v1",authorityRef:"explicit-source-v1",sourceRevision:1};
const row={database:target.database,oid:target.databaseOid,login:target.login,effective:target.login,address:"172.20.0.2",port:5432,superuser:false,bypass:false,now_ms:"1000"};
const query=(r:Record<string,unknown>)=>({async query(_sql:string){return {rows:[{...r}]};}});
const input=()=>({environment:"local" as const,databaseURL:"postgres://seats_app:private@127.0.0.1:20228/"+target.database,target:{...target},scope:{...scope},validFrom:new Date(500).toISOString(),validUntil:new Date(2000).toISOString(),ownerProbe:query({...row,login:"seats_t6_owner",effective:"seats_t6_owner",superuser:true,system_identifier:target.systemIdentifier}),applicationProbe:query(row)});
test("issued private context requires current real identity and exact source scope",async()=>{
 const i=input(),context=await attestLocalSyntheticRuntime(i);i.target.databaseOid="999";i.scope.sourceRevision=8;
 assert.equal(await allowsLocalSyntheticSource(context,query(row),scope),true);
 assert.equal(await allowsLocalSyntheticSource({...context},query(row),scope),false);
 assert.equal(await allowsLocalSyntheticSource(context,query(row),{...scope,sourceRevision:2}),false);
 assert.equal(await allowsLocalSyntheticSource(null,query(row),scope),false);
});
test("production, public/mismatched endpoints and non-scratch targets never mint",async()=>{
 for(const change of [{environment:"production" as const},{databaseURL:"postgres://seats_app:x@example.com:20228/"+target.database},{databaseURL:"postgres://seats_app:x@127.0.0.1:5432/"+target.database},{target:{...target,database:"retained"}},{databaseURL:"postgres://seats_app:x@127.0.0.1:20228/"+target.database+"?host=foreign"}])await assert.rejects(attestLocalSyntheticRuntime({...input(),...change}));
});
test("wrong actual cluster/OID/server/LOGIN/bypass refuses attestation",async()=>{
 for(const change of [{system_identifier:"1"},{oid:"1"},{address:null},{login:"other"}])await assert.rejects(attestLocalSyntheticRuntime({...input(),ownerProbe:query({...row,login:"seats_t6_owner",effective:"seats_t6_owner",superuser:true,system_identifier:target.systemIdentifier,...change})}));
 for(const change of [{oid:"1"},{address:"foreign"},{login:"seats_worker"},{effective:"seats_t6_owner"},{superuser:true},{bypass:true}])await assert.rejects(attestLocalSyntheticRuntime({...input(),applicationProbe:query({...row,...change})}));
});
test("same transaction current expiry and identity errors deny without leaked data",async()=>{
 const context=await attestLocalSyntheticRuntime(input());
 for(const change of [{now_ms:2000},{now_ms:499},{now_ms:"NaN"},{oid:"8"},{effective:"seats_t6_owner"},{bypass:true}])assert.equal(await allowsLocalSyntheticSource(context,query({...row,...change}),scope),false);
 assert.equal(await allowsLocalSyntheticSource(context,{async query(){throw new Error("private");}},scope),false);
});

// Regression: route consumers must receive actual DB observation time and sealed
// validity bounds without treating that factual DTO as a reusable capability.
test("source observation returns frozen actual database time and original sealed bounds",async()=>{
 const i=input(),context=await attestLocalSyntheticRuntime(i);
 i.validFrom=new Date(0).toISOString();i.validUntil=new Date(9000).toISOString();
 const value=await observeLocalSyntheticSource(context,query({...row,now_ms:1500}),scope);
 assert.deepEqual(value,{observedAt:new Date(1500).toISOString(),validFrom:new Date(500).toISOString(),validUntil:new Date(2000).toISOString()});
 assert.equal(Object.isFrozen(value),true);
 assert.equal(await observeLocalSyntheticSource(value,query(row),scope),null);
});
test("source observations require current exact identity scope and validity after query await",async()=>{
 const context=await attestLocalSyntheticRuntime(input());
 let calls=0;
 const actual={async query(){calls++;await Promise.resolve();return {rows:[{...row,now_ms:2000}]};}};
 assert.equal(await observeLocalSyntheticSource(context,actual,scope),null);assert.equal(calls,1);
 for(const change of [{now_ms:499},{oid:"8"},{login:"seats_worker"},{bypass:true}])assert.equal(await observeLocalSyntheticSource(context,query({...row,...change}),scope),null);
 assert.equal(await observeLocalSyntheticSource({...context},query(row),scope),null);
 assert.equal(await observeLocalSyntheticSource(context,query(row),{...scope,sourceRevision:2}),null);
 assert.equal(await observeLocalSyntheticSource(context,{async query(){throw new Error("private storage failure");}},scope),null);
});

test("controls owner is supported only by explicit server profile with actual original owner SQL",async()=>{
 // what_bug_this_catches: adding a role wildcard or trusting a profile string
 // admits an unrelated owner, while the actual controls owner still fails.
 const ownerProbe=query({...row,login:"seats_t8_controls_owner",effective:"seats_t8_controls_owner",superuser:true,system_identifier:target.systemIdentifier});
 const context=await attestLocalSyntheticRuntime({...input(),ownerProfile:"controls-t8-owner-v1",ownerProbe});
 assert.equal(await allowsLocalSyntheticSource(context,query(row),scope),true);
 await assert.rejects(attestLocalSyntheticRuntime({...input(),ownerProbe}));
 await assert.rejects(attestLocalSyntheticRuntime({...input(),ownerProfile:"controls-t8-owner-v1"}));
 await assert.rejects(attestLocalSyntheticRuntime({...input(),ownerProfile:"seats_t8_controls_owner" as LocalSyntheticOwnerProfile,ownerProbe}));
 for(const change of [{login:"seats_t6_owner"},{effective:"seats_t6_owner"},{superuser:false},{system_identifier:"99"},
  {database:"other_scratch_target"},{oid:"99"},{port:20228},{now_ms:2000},{now_ms:null}]) {
  await assert.rejects(attestLocalSyntheticRuntime({...input(),ownerProfile:"controls-t8-owner-v1",
   ownerProbe:query({...row,login:"seats_t8_controls_owner",effective:"seats_t8_controls_owner",superuser:true,system_identifier:target.systemIdentifier,...change})}),/Local synthetic source unavailable\./);
 }
});

test("both actual identity probes restrict original role to LOGIN and owner-only control-system SQL",async()=>{
 const i=input(),calls:string[]=[];
 const owner=i.ownerProbe.query.bind(i.ownerProbe),app=i.applicationProbe.query.bind(i.applicationProbe);
 i.ownerProbe={async query(sql){calls.push(sql);return owner(sql);}};
 i.applicationProbe={async query(sql){calls.push(sql);return app(sql);}};
 await attestLocalSyntheticRuntime(i);
 assert.equal(calls.length,2);
 for(const sql of calls)assert.match(sql,/WHERE rolname=session_user AND rolcanlogin/);
 assert.match(calls[0]!,/pg_control_system/);assert.doesNotMatch(calls[1]!,/pg_control_system/);
 for(const rows of [[],[{...row},{...row}]])await assert.rejects(attestLocalSyntheticRuntime({...input(),ownerProbe:{async query(){return {rows};}}}));
 for(const rows of [[],[{...row},{...row}]])await assert.rejects(attestLocalSyntheticRuntime({...input(),applicationProbe:{async query(){return {rows};}}}));
});

test("attestation captures exact profile primitives query functions and receivers before owner await",async()=>{
 // what_bug_this_catches: an in-flight owner probe swaps the app probe or its
 // query method and mints a context from observations of a different target.
 const i={...input(),ownerProfile:"controls-t8-owner-v1" as LocalSyntheticOwnerProfile};
 const app=i.applicationProbe,appQuery=app.query;
 let ownerCalls=0,appCalls=0;
 app.query=async function(this:typeof app,sql){assert.equal(this,app);appCalls++;return appQuery.call(this,sql);};
 const owner={async query(sql:string){
  assert.equal(this,owner);assert.match(sql,/pg_control_system/);ownerCalls++;
  i.environment="production" as typeof i.environment;i.databaseURL="postgres://foreign";
  i.ownerProfile="legacy-t6-owner-v1";i.target.databaseOid="999";i.scope.sourceRevision=999;
  i.validUntil=new Date(0).toISOString();
  app.query=async()=>{throw new Error("swapped query must not run");};
  i.applicationProbe=query({...row,oid:"999"});
  await Promise.resolve();
  return {rows:[{...row,login:"seats_t8_controls_owner",effective:"seats_t8_controls_owner",superuser:true,system_identifier:target.systemIdentifier}]};
 }};
 i.ownerProbe=owner;
 const context=await attestLocalSyntheticRuntime(i);
 assert.equal(ownerCalls,1);assert.equal(appCalls,1);
 assert.equal(await allowsLocalSyntheticSource(context,query(row),scope),true);
});

test("controls seal denies application-owner/worker substitution forged DTO cross-source expiry and query failure",async()=>{
 const context=await attestLocalSyntheticRuntime({...input(),ownerProfile:"controls-t8-owner-v1",
  ownerProbe:query({...row,login:"seats_t8_controls_owner",effective:"seats_t8_controls_owner",superuser:true,system_identifier:target.systemIdentifier})});
 for(const change of [{login:"seats_worker"},{effective:"seats_t8_controls_owner"},{superuser:true},{bypass:true},
  {database:"other_scratch_target"},{oid:"99"},{address:"172.20.0.3"},{port:20228},{now_ms:2000},{now_ms:499},{now_ms:true}])
  assert.equal(await allowsLocalSyntheticSource(context,query({...row,...change}),scope),false);
 for(const forged of [{},structuredClone(context),JSON.parse(JSON.stringify(context)),{ownerProfile:"controls-t8-owner-v1"}])
  assert.equal(await allowsLocalSyntheticSource(forged,query(row),scope),false);
 for(const changedScope of [{...scope,tenantId:"10000000-0000-4000-8000-000000000001"},{...scope,fixtureRef:"another"},
  {...scope,authorityRef:"another"},{...scope,sourceRevision:2}])
  assert.equal(await allowsLocalSyntheticSource(context,query(row),changedScope),false);
 assert.equal(await allowsLocalSyntheticSource(context,{async query(){throw new Error("private-password");}},scope),false);
 await assert.rejects(attestLocalSyntheticRuntime({...input(),ownerProfile:"controls-t8-owner-v1",environment:"production"}),/Local synthetic source unavailable\./);
});

test("actual microsecond start and expiry bounds are preserved at attestation and every observation",async()=>{
 // what_bug_this_catches: a .000999 start is rounded to .000 and admits an actual .000500 database clock.
 const base=String(Date.parse("2026-10-18T02:00:00.000Z")),app=(fraction:string)=>({...row,now_ms:`${base}.${fraction}`}),
  owner=(fraction:string)=>({...app(fraction),login:"seats_t6_owner",effective:"seats_t6_owner",superuser:true,system_identifier:target.systemIdentifier});
 const boundary={...input(),validFrom:"2026-10-18T02:00:00.000999Z",validUntil:"2026-10-18T02:00:00.002001Z",
  ownerProbe:query(owner("500000")),applicationProbe:query(app("500000"))};
 await assert.rejects(attestLocalSyntheticRuntime(boundary));
 const i={...boundary,validFrom:"2026-10-18T02:00:00.000500Z",validUntil:"2026-10-18T02:00:00.000999Z"},context=await attestLocalSyntheticRuntime(i);
 assert.deepEqual(await observeLocalSyntheticSource(context,query(app("501000")),scope),{
  observedAt:"2026-10-18T02:00:00.000501Z",validFrom:i.validFrom,validUntil:i.validUntil});
 assert.equal(await allowsLocalSyntheticSource(context,query(app("499000")),scope),false);
 assert.equal(await allowsLocalSyntheticSource(context,query(app("998000")),scope),true);
 assert.equal(await allowsLocalSyntheticSource(context,query(app("999000")),scope),false);
});

test("negative epoch numeric DB observations retain microseconds without truncation toward zero",async()=>{
 const i={...input(),validFrom:"1969-12-31T23:59:59.999001Z",validUntil:"1970-01-01T00:00:00.000001Z",
  ownerProbe:query({...row,now_ms:"-0.999",login:"seats_t6_owner",effective:"seats_t6_owner",superuser:true,system_identifier:target.systemIdentifier}),
  applicationProbe:query({...row,now_ms:"-0.999"})};
 const context=await attestLocalSyntheticRuntime(i);
 assert.deepEqual(await observeLocalSyntheticSource(context,query({...row,now_ms:"-0.998"}),scope),{
  observedAt:"1969-12-31T23:59:59.999002Z",validFrom:i.validFrom,validUntil:i.validUntil});
});

test("malformed calendar and unsupported timestamp or numeric precision never mints a source seal",async()=>{
 for(const validFrom of ["2026-02-30T00:00:00Z","2026-10-18T02:00:00.0000001Z","2026-10-18T02:00:00+24:00"])
  await assert.rejects(attestLocalSyntheticRuntime({...input(),validFrom,validUntil:"2026-10-19T00:00:00Z"}));
 for(const now_ms of ["1000.0001","1e3","1000junk",1000.0001])
  await assert.rejects(attestLocalSyntheticRuntime({...input(),ownerProbe:query({...row,now_ms,login:"seats_t6_owner",effective:"seats_t6_owner",superuser:true,system_identifier:target.systemIdentifier})}));
});
