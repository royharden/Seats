/** Actual private metadata capability over scripted auth-only SQL transport.
 * Source30 current-head proof and source24 own-ID SQL remain separate checks. */
import assert from "node:assert/strict";
import test from "node:test";
import type { Tx } from "@seats/db";
import { authorizeCurrentAuthorityDiscovery,recheckCurrentAuthorityDiscovery,normalizeAuthorityDiscoveryScope } from "../src/authority-discovery.ts";
import { CurrentAuthorityUnavailableError, recheckCurrentPurpose } from "../src/current-purpose.ts";
const id=(n:number)=>`c0000000-0000-4000-8000-${String(n).padStart(12,"0")}`;
const tenant=id(1),person=id(2),identity={userId:id(3),sessionId:id(4)},scope={tenantId:tenant,purpose:"assisted-own-scope" as const};
function fixture(){
 const state={live:true,member:true,revision:"2",version:4,expires:"2026-10-19T00:00:00Z",
  context:{tenant:"",actor:"",capabilities:""},armed:false};const log:string[]=[];
 const tx:Tx={async query<T extends Record<string,unknown>>(sql:string,params:readonly unknown[]=[]):Promise<T[]>{
  log.push(sql);let rows:Record<string,unknown>[];
  if(sql.includes("seats_lock_current_authority"))rows=[{locked:true}];
  else if(sql.includes("FROM identity_session"))rows=state.live?[{id:identity.sessionId,user_id:identity.userId,expires_at:state.expires}]:[];
  else if(sql.includes("seats_authorize"))rows=[{person_id:person,tenant_id:params[1],capabilities:state.member?["member"]:[]}];
  else if(sql.includes("authority-discovery:metadata-context")){
   state.context={tenant:params[0] as string,actor:"",capabilities:""};rows=[{...state.context}];
  }
  else if(sql.includes("authority-discovery:clear-context")){
   state.context={tenant:"",actor:"",capabilities:""};rows=[{...state.context}];
  }
  else if(sql.includes("seats_set_context")){
   state.context={tenant:params[0] as string,actor:params[1] as string,capabilities:params[2] as string};state.armed=true;rows=[];
  }
  else if(sql.includes("FROM public.membership m"))rows=[{capabilities:state.member?["member"]:[],membership_revision:state.revision,version:state.version}];
  else if(sql.includes("authority-discovery:auth-metadata"))rows=[{observed_at:"2026-10-18T03:00:00.000001Z"}];
  else throw Error("No business source permitted in metadata phase: "+sql);
  return rows as T[];
 }};return{tx,state,log};
}
test("metadata grant is private original-Tx auth only and cannot authorize a member action",async()=>{
 // what_bug_this_catches: a scope-unbound head token or metadata grant becoming business permission before real scope/factor.
 const h=fixture(),a=await authorizeCurrentAuthorityDiscovery(h.tx,identity,scope);assert.ok(a.ok);
 assert.equal(await recheckCurrentAuthorityDiscovery(h.tx,a.grant,scope),true);
 assert.equal(await recheckCurrentPurpose(h.tx,a.grant as never,{tenantId:tenant,purpose:"request-own"}),false);
 assert.equal(h.log.some(sql=>/assisted_companionship|roster|phone_number|people_profile|ride_request/.test(sql)),false);
});
test("scope is closed with no fake own IDs, operator role or business selectors",()=>{
 for(const extra of [{companionshipIds:[]},{subjectId:id(8)},{mode:"operator"},{purpose:"block-own"},{occurrenceId:id(9)}])
  assert.equal(normalizeAuthorityDiscoveryScope({...scope,...extra}),null);
 assert.equal(normalizeAuthorityDiscoveryScope({tenantId:tenant}),null);
});
test("copies, other Tx/query and a different tenant cannot reuse genuine metadata capability",async()=>{
 const h=fixture(),a=await authorizeCurrentAuthorityDiscovery(h.tx,identity,scope);assert.ok(a.ok);
 assert.equal(await recheckCurrentAuthorityDiscovery(h.tx,{...a.grant},scope),false);
 assert.equal(await recheckCurrentAuthorityDiscovery({query:h.tx.query},a.grant,scope),false);
 assert.equal(await recheckCurrentAuthorityDiscovery(h.tx,a.grant,{...scope,tenantId:id(99)}),false);
 h.tx.query=async()=>[];assert.equal(await recheckCurrentAuthorityDiscovery(h.tx,a.grant,scope),false);
});
for(const change of ["session","member","incarnation","version","expiry"] as const)test(`actual ${change} invalidation revokes metadata discovery`,async()=>{
 const h=fixture(),a=await authorizeCurrentAuthorityDiscovery(h.tx,identity,scope);assert.ok(a.ok);
 if(change==="session")h.state.live=false;else if(change==="member")h.state.member=false;else if(change==="incarnation")h.state.revision="3";
 else if(change==="version")h.state.version++;else h.state.expires="2026-10-18T03:00:00.000001Z";
 assert.equal(await recheckCurrentAuthorityDiscovery(h.tx,a.grant,scope),false);
});

test("discovery rejects identity accessors before invoking them or issuing SQL",async()=>{
 // what_bug_this_catches: historical discovery reads user/session getters before validating the metadata capability input.
 const h=fixture();let reads=0;
 const supplied={get userId(){reads++;return identity.userId;},sessionId:identity.sessionId};
 assert.equal((await authorizeCurrentAuthorityDiscovery(h.tx,supplied,scope)).ok,false);
 assert.equal(reads,0);assert.equal(h.log.length,0);
});
test("discovery rejects a query accessor without evaluating it",async()=>{
 // what_bug_this_catches: a getter can choose a different transaction reader between discovery phases.
 const h=fixture(),query=h.tx.query;let reads=0;
 Object.defineProperty(h.tx,"query",{enumerable:true,configurable:true,get(){reads++;return query;}});
 assert.equal((await authorizeCurrentAuthorityDiscovery(h.tx,identity,scope)).ok,false);
 assert.equal(reads,0);assert.equal(h.log.length,0);
});
test("discovery rejects ambiguous actor rows rather than trusting the first",async()=>{
 // what_bug_this_catches: generic authorizeActor accepts the first row and silently discards a conflicting principal.
 const h=fixture(),original=h.tx.query;
 h.tx.query=async<T extends Record<string,unknown>>(sql:string,params?:readonly unknown[]):Promise<T[]>=>{
  const rows=await Reflect.apply(original,h.tx,[sql,params]) as T[];
  return sql.includes("seats_authorize")?[...rows,{person_id:id(90),tenant_id:tenant,capabilities:["member"]}] as T[]:rows;
 };
 assert.equal((await authorizeCurrentAuthorityDiscovery(h.tx,identity,scope)).ok,false);
 assert.equal(h.log.some(sql=>sql.includes("seats_set_context")),false);
});
test("discovery rejects proxy scope without running its traps",()=>{
 // what_bug_this_catches: metadata normalization executes attacker-controlled ownKeys/descriptor traps.
 let traps=0;const supplied=new Proxy(scope,{ownKeys(target){traps++;return Reflect.ownKeys(target);}});
 assert.equal(normalizeAuthorityDiscoveryScope(supplied),null);assert.equal(traps,0);
});
test("discovery invokes only the captured query body, ignoring function-owned call/apply",async()=>{
 // what_bug_this_catches: a function-owned invocation hook manufactures current auth metadata.
 const h=fixture();let hooks=0;
 Object.defineProperties(h.tx.query,{call:{value:()=>{hooks++;throw Error("owned call");}},apply:{value:()=>{hooks++;throw Error("owned apply");}}});
 assert.equal((await authorizeCurrentAuthorityDiscovery(h.tx,identity,scope)).ok,true);assert.equal(hooks,0);
});

test("metadata success retains only its private grant and leaves no SQL business context",async()=>{
 // what_bug_this_catches: a pre-factor metadata grant arms tenant/actor/capability RLS settings that bypass the later full purpose.
 const h=fixture(),issued=await authorizeCurrentAuthorityDiscovery(h.tx,identity,scope);assert.ok(issued.ok);
 assert.deepEqual(h.state.context,{tenant:"",actor:"",capabilities:""});assert.equal(h.state.armed,false);
 assert.equal(await recheckCurrentPurpose(h.tx,issued.grant as never,{tenantId:tenant,purpose:"profile-own"}),false);
});
for(const defect of ["revision","version","expiry"] as const)test(`post-context ${defect} denial clears all three SQL settings`,async()=>{
 const h=fixture();if(defect==="revision")h.state.revision="bad";else if(defect==="version")h.state.version=-1;
 else h.state.expires="2026-10-18T03:00:00.000001Z";
 assert.equal((await authorizeCurrentAuthorityDiscovery(h.tx,identity,scope)).ok,false);
 assert.deepEqual(h.state.context,{tenant:"",actor:"",capabilities:""});assert.equal(h.state.armed,false);
});
for(const change of ["session","member","incarnation","version","expiry"] as const)test(`metadata ${change} revocation leaves no prior discovery context`,async()=>{
 const h=fixture(),issued=await authorizeCurrentAuthorityDiscovery(h.tx,identity,scope);assert.ok(issued.ok);
 if(change==="session")h.state.live=false;else if(change==="member")h.state.member=false;else if(change==="incarnation")h.state.revision="9";
 else if(change==="version")h.state.version++;else h.state.expires="2026-10-18T03:00:00.000001Z";
 assert.equal(await recheckCurrentAuthorityDiscovery(h.tx,issued.grant,scope),false);
 assert.deepEqual(h.state.context,{tenant:"",actor:"",capabilities:""});assert.equal(h.state.armed,false);
});
test("metadata storage failure clears context and still requires rollback",async()=>{
 const h=fixture(),original=h.tx.query;
 h.tx.query=async<T extends Record<string,unknown>>(sql:string,params?:readonly unknown[]):Promise<T[]>=>{
  if(sql.includes("FROM public.membership"))throw Error("synthetic storage failure");
  return await Reflect.apply(original,h.tx,[sql,params]) as T[];
 };
 await assert.rejects(authorizeCurrentAuthorityDiscovery(h.tx,identity,scope),/rollback required/);
 assert.deepEqual(h.state.context,{tenant:"",actor:"",capabilities:""});assert.equal(h.state.armed,false);
});
test("unconfirmed context cleanup never returns a private metadata grant",async()=>{
 const h=fixture(),original=h.tx.query;
 h.tx.query=async<T extends Record<string,unknown>>(sql:string,params?:readonly unknown[]):Promise<T[]>=>
  sql.includes("authority-discovery:clear-context")?[]:await Reflect.apply(original,h.tx,[sql,params]) as T[];
 await assert.rejects(authorizeCurrentAuthorityDiscovery(h.tx,identity,scope),/rollback required/);
});

test("aborted PostgreSQL cleanup error preserves the typed rollback-required boundary",async()=>{
 // what_bug_this_catches: finally query throws25P02 and replaces the intended typed service-unavailable error after a prior SQL failure.
 const h=fixture(),original=h.tx.query;let aborted=false,cleanupAttempts=0;
 h.tx.query=async<T extends Record<string,unknown>>(sql:string,params?:readonly unknown[]):Promise<T[]>=>{
  if(sql.includes("FROM public.membership")){aborted=true;throw Object.assign(Error("permission denied for table membership"),{code:"42501"});}
  if(aborted){if(sql.includes("authority-discovery:clear-context"))cleanupAttempts++;throw Object.assign(Error("current transaction is aborted, commands ignored until end of transaction block"),{code:"25P02"});}
  return await Reflect.apply(original,h.tx,[sql,params]) as T[];
 };
 await assert.rejects(authorizeCurrentAuthorityDiscovery(h.tx,identity,scope),CurrentAuthorityUnavailableError);
 assert.equal(cleanupAttempts,1);
});
