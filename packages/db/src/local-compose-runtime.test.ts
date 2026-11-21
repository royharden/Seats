import {test} from "node:test";
import assert from "node:assert/strict";
import {attestLocalComposeRuntime,scopeLocalComposeRuntime,allowsLocalSyntheticSource,observeLocalSyntheticSource,
 attestLocalSyntheticRuntime,LOCAL_COMPOSE_MAX_VALIDITY_MS} from "./local-synthetic-runtime.ts";

const database="seats_omni21_dl3",ownerLogin="seats_omni21_dl3";
const scope={tenantId:"d4501200-0000-4000-8000-000000000001",fixtureRef:"local-compose-stack-v1",authorityRef:"local-compose-stack-authority-v1",sourceRevision:1};
const appRow={database,oid:"16389",login:"seats_app",effective:"seats_app",address:"172.20.0.2",port:5432,superuser:false,bypass:false,now_ms:"1000"};
const ownerRow={...appRow,login:ownerLogin,effective:ownerLogin,superuser:true,bypass:true,system_identifier:"7697015834803978278"};
const query=(r:Record<string,unknown>)=>({async query(_sql:string){return {rows:[{...r}]};}});
const input=()=>({environment:"local",databaseURL:`postgres://seats_app:fixture@postgres:5432/${database}`,
 ownerDatabaseURL:`postgres://${ownerLogin}:fixture@postgres:5432/${database}`,validForMs:1000,
 ownerProbe:query(ownerRow),applicationProbe:query(appRow)});

test("compose endpoint, stack database name and POSTGRES_USER owner attest with live OID and cluster identity",async()=>{
 const runtime=await attestLocalComposeRuntime(input());
 const context=scopeLocalComposeRuntime(runtime,scope);
 assert.equal(await allowsLocalSyntheticSource(context,query(appRow),scope),true);
 // The OID was read from the owner probe, so a different live database is refused afterwards.
 assert.equal(await allowsLocalSyntheticSource(context,query({...appRow,oid:"999"}),scope),false);
 assert.deepEqual(await observeLocalSyntheticSource(context,query({...appRow,now_ms:1500}),scope),
  {observedAt:new Date(1500).toISOString(),validFrom:new Date(1000).toISOString(),validUntil:new Date(2000).toISOString()});
});
test("the published loopback port of the same stack is accepted too",async()=>{
 await attestLocalComposeRuntime({...input(),environment:"test",databaseURL:`postgres://seats_app:fixture@127.0.0.1:20943/${database}`,
  ownerDatabaseURL:`postgres://${ownerLogin}:fixture@127.0.0.1:20943/${database}`});
});
test("production and any environment other than local or test never mint",async()=>{
 for(const environment of ["production","staging","","LOCAL","development"])
  await assert.rejects(attestLocalComposeRuntime({...input(),environment}),/Local synthetic source unavailable/);
});
test("foreign endpoints, mismatched owner/application targets and service logins refuse",async()=>{
 const app=(change:string)=>({...input(),databaseURL:change}),own=(change:string)=>({...input(),ownerDatabaseURL:change});
 for(const candidate of [
  app(`postgres://seats_app:x@example.com:5432/${database}`),app(`postgres://seats_app:x@postgres:5433/${database}`),
  app(`postgres://seats_app:x@127.0.0.1:5432/${database}`),app(`postgres://seats_app:x@postgres:5432/other_db`),
  app(`postgres://seats_worker:x@postgres:5432/${database}`),app(`postgres://seats_app:x@postgres:5432/${database}?sslmode=disable`),
  app(`https://seats_app:x@postgres:5432/${database}`),
  own(`postgres://${ownerLogin}:x@127.0.0.1:20943/${database}`),own(`postgres://${ownerLogin}:x@postgres:5432/seats_other`),
  own(`postgres://seats_app:x@postgres:5432/${database}`),own(`postgres://seats_worker:x@postgres:5432/${database}`),
  own(`postgres://postgres:x@postgres:5432/${database}`),
  {...input(),validForMs:0},{...input(),validForMs:LOCAL_COMPOSE_MAX_VALIDITY_MS+1},{...input(),validForMs:1.5},
 ])await assert.rejects(attestLocalComposeRuntime(candidate),/Local synthetic source unavailable/);
});
test("wrong live owner or application identity refuses attestation",async()=>{
 for(const change of [{superuser:false},{login:"other"},{effective:"seats_app"},{database:"other"},{oid:"0"},{oid:16389},
  {system_identifier:null},{address:null},{port:20943},{now_ms:"NaN"}])
  await assert.rejects(attestLocalComposeRuntime({...input(),ownerProbe:query({...ownerRow,...change})}));
 for(const change of [{oid:"1"},{address:"foreign"},{login:"seats_worker"},{effective:ownerLogin},{superuser:true},{bypass:true},{database:"other"},{now_ms:"999"}])
  await assert.rejects(attestLocalComposeRuntime({...input(),applicationProbe:query({...appRow,...change})}));
 await assert.rejects(attestLocalComposeRuntime({...input(),ownerProbe:{async query(){return {rows:[]};}}}));
 await assert.rejects(attestLocalComposeRuntime({...input(),applicationProbe:{async query(){throw new Error("private");}}}));
});
test("a ward context is exact: other ward, clone, expiry and unsealed runtimes are refused",async()=>{
 const runtime=await attestLocalComposeRuntime(input());
 const context=scopeLocalComposeRuntime(runtime,scope);
 const other={...scope,tenantId:"d4501200-0000-4000-8000-000000000002"};
 assert.equal(await allowsLocalSyntheticSource(context,query(appRow),other),false);
 assert.equal(await allowsLocalSyntheticSource({...context},query(appRow),scope),false);
 assert.equal(await allowsLocalSyntheticSource(runtime,query(appRow),scope),false);
 assert.equal(await allowsLocalSyntheticSource(context,query({...appRow,now_ms:2000}),scope),false);
 assert.equal(await allowsLocalSyntheticSource(context,query({...appRow,now_ms:999}),scope),false);
 assert.throws(()=>scopeLocalComposeRuntime({...runtime},scope));
 assert.throws(()=>scopeLocalComposeRuntime(null,scope));
 assert.throws(()=>scopeLocalComposeRuntime(context,scope));
 for(const bad of [{...scope,tenantId:"ward"},{...scope,fixtureRef:" "},{...scope,authorityRef:""},{...scope,sourceRevision:0}])
  assert.throws(()=>scopeLocalComposeRuntime(runtime,bad));
});
test("the scratch profile still refuses the compose endpoint and stack database name",async()=>{
 const target={database,databaseOid:"16389",systemIdentifier:"7697015834803978278",login:"seats_app" as const};
 await assert.rejects(attestLocalSyntheticRuntime({environment:"local",databaseURL:`postgres://seats_app:x@postgres:5432/${database}`,target,scope,
  validFrom:new Date(500).toISOString(),validUntil:new Date(2000).toISOString(),ownerProbe:query(ownerRow),applicationProbe:query(appRow)}));
 await assert.rejects(attestLocalSyntheticRuntime({environment:"local",databaseURL:`postgres://seats_app:x@127.0.0.1:20943/${database}`,target,scope,
  validFrom:new Date(500).toISOString(),validUntil:new Date(2000).toISOString(),ownerProbe:query(ownerRow),applicationProbe:query(appRow)}));
});
