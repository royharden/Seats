/** Actual canonical purpose and own-supply factory over scripted SQL transport;
 * no PostgreSQL roles/locks or external private-session acceptance proof. */
import assert from "node:assert/strict";
import test from "node:test";
import type { Tx } from "@seats/db";
import { authorizeCurrentPurpose, recheckCurrentPurpose, type PurposeScope } from "../src/current-purpose.ts";
import { createRequestBoundSupplyFactory } from "../../../../apps/api/src/bootstrap/supply-runtime.ts";
import { readMemberSessionFactor } from "../src/member-session-factor.ts";
import { types as nodeTypes } from "node:util";
const id=(n:number)=>`10000000-0000-4000-8000-${String(n).padStart(12,"0")}`;
const tenant=id(1),occurrence=id(2),person=id(3),sessionId=id(4),user=id(5);
function fixture(){
 const state={live:true,expires:"2026-10-19T00:00:00Z",version:7,membershipRevision:"2",capabilities:["member","super-leader"]};
 const log:string[]=[];
 const tx:Tx={async query<T extends Record<string,unknown>>(sql:string,params:readonly unknown[]=[]):Promise<T[]>{
  log.push(sql);let rows:Record<string,unknown>[];
  if(sql.includes("seats_lock_current_authority"))rows=[{locked:true}];
  else if(sql.includes("FROM identity_session"))rows=state.live?[{id:params[0],user_id:params[1],expires_at:state.expires}]:[];
  else if(sql.includes("seats_authorize"))rows=[{person_id:person,tenant_id:params[1],capabilities:[...state.capabilities]}];
  else if(sql.includes("seats_set_context"))rows=[];
  else if(sql.includes("member-session:source-start"))rows=[{observed_at:"2026-10-18T03:00:00Z"}];
  else if(sql.includes("seats_read_member_session_factor"))rows=[{session_id:params[0],user_id:params[1],tenant_id:params[2],principal_id:person,session_kind:"individual",companionship_id:null,factor_generation:null,verification_id:null,acting_occupant_id:null,credential_version:null,authority_revision:"a".repeat(64),observed_at:"2026-10-18T03:00:00Z",valid_until:"2026-10-18T04:00:00Z",source_ref:"assisted24:member-session:individual:"+person,checked_at:"2026-10-18T03:00:00Z",actor_role:"seats_app",login_role:"seats_app",isolation:"read committed"}];
  else if(sql.includes("membership_revision"))rows=[{capabilities:[...state.capabilities],version:state.version,membership_revision:state.membershipRevision}];
  else if(sql.includes("SELECT occurrence_id::text FROM occurrence"))rows=[{occurrence_id:params[0]}];
  else if(sql.includes("supply-runtime:own-custody"))rows=[{offer_id:id(6)}];
  else if(sql.includes("driver_commitment_id::text"))rows=[{driver_commitment_id:id(7),vehicle_commitment_id:id(8),published:true}];
  else throw new Error("Unexpected scripted purpose query");
  return rows as T[];
 }};
 const identity={userId:user,sessionId};
 return{tx,identity,state,log};
}

test("F2 invocation: forged own call cannot restore an absent current session",async()=>{
 // what_bug_this_catches: function identity stays unchanged while its own call
 // supplies session rows that the real transaction reader confirms absent.
 const f=fixture(),query=f.tx.query;f.state.live=false;let forgedCalls=0;
 Object.defineProperty(query,"call",{configurable:true,value:(receiver:Tx,sql:string,args:readonly unknown[]=[])=>{
  forgedCalls++;assert.equal(receiver,f.tx);const live=f.state.live;
  if(sql.includes("FROM identity_session"))f.state.live=true;
  try{return Reflect.apply(query,f.tx,[sql,args]);}finally{f.state.live=live;}
 }});
 assert.equal((await authorizeCurrentPurpose(f.tx,f.identity,{tenantId:tenant,purpose:"calendar-read"})).ok,false);
 assert.equal(forgedCalls,0);
});

test("F2 invocation: late call getter cannot revive an issued grant after revocation",async()=>{
 const f=fixture(),scope:PurposeScope={tenantId:tenant,purpose:"calendar-read"};
 const issued=await authorizeCurrentPurpose(f.tx,f.identity,scope);assert.ok(issued.ok);
 f.state.live=false;const query=f.tx.query;let getterReads=0;
 Object.defineProperty(query,"call",{configurable:true,get(){getterReads++;return(_receiver:Tx,sql:string,args:readonly unknown[]=[])=>{
  const live=f.state.live;if(sql.includes("FROM identity_session"))f.state.live=true;
  try{return Reflect.apply(query,f.tx,[sql,args]);}finally{f.state.live=live;}
 };}});
 assert.equal(await recheckCurrentPurpose(f.tx,issued.grant,scope),false);
 assert.equal(getterReads,0);
});

test("F2 invocation: member witness must come from the captured body rather than own call",async()=>{
 // what_bug_this_catches: real current session/membership plus absent factor
 // becoming an individual grant through the factor reader's query.call lookup.
 const f=fixture(),base=f.tx.query;let forgedCalls=0;
 const original:Tx["query"]=async<T extends Record<string,unknown>>(sql:string,args:readonly unknown[]=[])=>
  (sql.includes("seats_read_member_session_factor")?[]:await Reflect.apply(base,f.tx,[sql,args])) as T[];
 f.tx.query=original;
 Object.defineProperty(original,"call",{configurable:true,value:(_receiver:Tx,sql:string,args:readonly unknown[]=[])=>{
  forgedCalls++;return Reflect.apply(base,f.tx,[sql,args]);
 }});
 assert.equal((await authorizeCurrentPurpose(f.tx,f.identity,{tenantId:tenant,purpose:"calendar-read"})).ok,false);
 assert.equal(forgedCalls,0);
});

test("F2 invocation: direct member-factor accessor is denied without getter evaluation",async()=>{
 const f=fixture(),query=f.tx.query;let getterReads=0;
 Object.defineProperty(f.tx,"query",{enumerable:true,configurable:true,get(){getterReads++;return query;}});
 assert.equal(await readMemberSessionFactor(f.tx,f.identity,tenant,person,f.state.expires),null);
 assert.equal(getterReads,0);
});

test("F2 invocation: proxy query is denied before its apply trap can read authority",async()=>{
 const f=fixture(),query=f.tx.query;let traps=0;
 f.tx.query=new Proxy(query,{apply(target,receiver,args){traps++;return Reflect.apply(target,receiver,args);}});
 assert.equal((await authorizeCurrentPurpose(f.tx,f.identity,{tenantId:tenant,purpose:"calendar-read"})).ok,false);
 assert.equal(traps,0);
});

test("F3 invocation: parameterless member clock preserves original query argument arity",async()=>{
 // what_bug_this_catches: a captured invocation helper silently substitutes []
 // for an omitted Tx parameter before real driver behavior has been established.
 const f=fixture(),base=f.tx.query;const arity:number[]=[];
 f.tx.query=async function<T extends Record<string,unknown>>(sql:string,args?:readonly unknown[]):Promise<T[]>{
  assert.equal(this,f.tx);arity.push(arguments.length);
  return await Reflect.apply(base,f.tx,Array.from(arguments)) as T[];
 };
 assert.ok(await readMemberSessionFactor(f.tx,f.identity,tenant,person,f.state.expires));
 assert.deepEqual(arity,[1,2]);
});

test("F3 invocation: post-import isProxy replacement cannot admit a proxy member reader",async()=>{
 const f=fixture(),base=f.tx.query;let traps=0;
 f.tx.query=new Proxy(base,{apply(target,receiver,args){traps++;return Reflect.apply(target,receiver,args);}});
 const saved=nodeTypes.isProxy;
 try{
  nodeTypes.isProxy=()=>false;
  assert.equal(await readMemberSessionFactor(f.tx,f.identity,tenant,person,f.state.expires),null);
  assert.equal(traps,0);
 }finally{nodeTypes.isProxy=saved;}
});

test("legacy purpose includes canonical account witness without borrowing a scoped record grant",async()=>{
 // what_bug_this_catches: a legacy purpose bypasses canonical account classification or borrows unrelated record authority.
 const f=fixture(),scope:PurposeScope={tenantId:tenant,purpose:"calendar-read"};
 const result=await authorizeCurrentPurpose(f.tx,f.identity,scope);assert.ok(result.ok);
 assert.match(result.grant.authorityRevision,/^[a-f0-9]{64}$/);
 assert.ok(f.log.some(sql=>sql.includes("seats_read_member_session_factor")));
 assert.ok(await recheckCurrentPurpose(f.tx,result.grant,scope));
 assert.equal(f.log.some(sql=>sql.includes("seats_read_assisted_purpose_authority")||sql.includes("seats_read_standing_purpose_authority")),false);
 assert.equal(Object.hasOwn(result.grant,"scope"),false);
});
test("equivalent recognized purpose properties have canonical authority regardless insertion order",async()=>{
 // what_bug_this_catches: JSON.stringify of caller field order changes the
 // authority hash and falsely refuses same-Tx genuine supply reauthorization.
 const f=fixture();
 const a=await authorizeCurrentPurpose(f.tx,f.identity,{tenantId:tenant,occurrenceId:occurrence,purpose:"offer-own"});
 const b=await authorizeCurrentPurpose(f.tx,f.identity,{purpose:"offer-own",occurrenceId:occurrence,tenantId:tenant});
 assert.ok(a.ok&&b.ok);assert.equal(a.grant.authorityRevision,b.grant.authorityRevision);
 assert.ok(await recheckCurrentPurpose(f.tx,a.grant,{purpose:"offer-own",tenantId:tenant,occurrenceId:occurrence}));
});
test("normalized UUIDs and omitted/explicit undefined occurrence share exact optional semantics",async()=>{
 const f=fixture();const a=await authorizeCurrentPurpose(f.tx,f.identity,{tenantId:tenant,purpose:"calendar-read"});
 const b=await authorizeCurrentPurpose(f.tx,f.identity,{occurrenceId:undefined,purpose:"calendar-read",tenantId:tenant.toUpperCase()});
 assert.ok(a.ok&&b.ok);assert.equal(a.grant.authorityRevision,b.grant.authorityRevision);assert.equal(a.grant.occurrenceId,null);
});
test("only recognized scope fields enter authority; caller extras grant no new purpose",async()=>{
 const f=fixture(),a=await authorizeCurrentPurpose(f.tx,f.identity,{tenantId:tenant,purpose:"offer-own",occurrenceId:occurrence});
 const submitted=Object.assign({foreignPermission:true},{occurrenceId:occurrence,purpose:"offer-own" as const,tenantId:tenant});
 const b=await authorizeCurrentPurpose(f.tx,f.identity,submitted);assert.ok(a.ok&&b.ok);assert.equal(a.grant.authorityRevision,b.grant.authorityRevision);
 assert.deepEqual(Object.keys(b.grant).sort(),["tenantId","principalId","purpose","occurrenceId","authorityRevision","tenantVersion"].sort());
});
for(const change of ["tenant","purpose","occurrence","session","user","membership","capabilities","tenant version","expiry"] as const)test(`actual ${change} remains an authority hash input`,async()=>{
 const f=fixture(),scope:PurposeScope={tenantId:tenant,purpose:"offer-own",occurrenceId:occurrence};
 const a=await authorizeCurrentPurpose(f.tx,f.identity,scope);assert.ok(a.ok);
 const identity={...f.identity};
 if(change==="tenant")scope.tenantId=id(10);
 if(change==="purpose")scope.purpose="calendar-read";
 if(change==="occurrence")scope.occurrenceId=id(11);
 if(change==="session")identity.sessionId=id(12);
 if(change==="user")identity.userId=id(13);
 if(change==="membership")f.state.membershipRevision="3";
 if(change==="capabilities")f.state.capabilities=["member"];
 if(change==="tenant version")f.state.version++;
 if(change==="expiry")f.state.expires="2026-10-20T00:00:00Z";
 const b=await authorizeCurrentPurpose(f.tx,identity,scope);assert.ok(b.ok);assert.notEqual(b.grant.authorityRevision,a.grant.authorityRevision);
});
test("genuine original Tx WeakMap capability still refuses clone/crossTx/scope/role/session revocation",async()=>{
 const f=fixture(),scope:PurposeScope={tenantId:tenant,purpose:"publish-plan",occurrenceId:occurrence};
 const a=await authorizeCurrentPurpose(f.tx,f.identity,scope);assert.ok(a.ok);
 assert.equal(await recheckCurrentPurpose(f.tx,structuredClone(a.grant),scope),false);
 assert.equal(await recheckCurrentPurpose({query:f.tx.query},a.grant,scope),false);
 assert.equal(await recheckCurrentPurpose(f.tx,a.grant,{...scope,purpose:"offer-own"}),false);
 f.state.capabilities=["member"];assert.equal(await recheckCurrentPurpose(f.tx,a.grant,scope),false);
 f.state.capabilities=["member","super-leader"];f.state.live=false;assert.equal(await recheckCurrentPurpose(f.tx,a.grant,scope),false);
});
test("actual own-supply canonical factory reauthorizes equivalent original grant and reaches custody SQL",async()=>{
 const f=fixture(),a=await authorizeCurrentPurpose(f.tx,f.identity,{occurrenceId:occurrence,purpose:"offer-own",tenantId:tenant});assert.ok(a.ok);
 const factory=createRequestBoundSupplyFactory({fixtureRef:"synthetic-protocol-only",authorityRef:"explicit-scripted-source",sourceRevision:1,
  matrixIdentity:{recordedMatrixDigest:()=>{throw new Error("not used by custody");},planningConfigRevision:()=>{throw new Error("not used by custody");}}});
 const ports=await factory({tx:f.tx,purpose:a.grant,session:f.identity,actor:a.actor});
 assert.equal(await ports.publicationCustody(f.tx,{tenantId:tenant,occurrenceId:occurrence,offerId:id(6),driverCommitmentId:id(7),vehicleCommitmentId:id(8)}),"published");
 assert.ok(f.log.some(sql=>sql.includes("supply-runtime:own-custody")));
 f.state.live=false;assert.equal(await ports.publicationCustody(f.tx,{tenantId:tenant,occurrenceId:occurrence,offerId:id(6),driverCommitmentId:id(7),vehicleCommitmentId:id(8)}),"unavailable");
});

// what_bug_this_catches: WP10 uses an unrelated existing purpose or turns a
// current member grant into leader authority/another command/copyable DTO.
for(const purpose of ["block-own","history-own","block-leader","governance-manage","accept-policy"] as const)
test(`recognized ${purpose} retains current original-Tx ward prerequisite and revocation`,async()=>{
 const f=fixture(),scope:PurposeScope={tenantId:tenant,purpose};f.state.capabilities=["member"];
 const leader=purpose==="block-leader"||purpose==="governance-manage";
 assert.equal((await authorizeCurrentPurpose(f.tx,f.identity,scope)).ok,!leader);
 f.state.capabilities=["member","super-leader"];
 const result=await authorizeCurrentPurpose(f.tx,f.identity,scope);assert.ok(result.ok);
 assert.equal(result.grant.principalId,person);assert.equal(result.grant.occurrenceId,null);
 assert.equal(await recheckCurrentPurpose(f.tx,result.grant,scope),true);
 assert.equal(await recheckCurrentPurpose(f.tx,{...result.grant},scope),false);
 assert.equal(await recheckCurrentPurpose({query:f.tx.query},result.grant,scope),false);
 assert.equal(await recheckCurrentPurpose(f.tx,result.grant,{...scope,purpose:"calendar-read"}),false);
 f.state.membershipRevision="9";assert.equal(await recheckCurrentPurpose(f.tx,result.grant,scope),false);
 f.state.membershipRevision="2";f.state.live=false;assert.equal(await recheckCurrentPurpose(f.tx,result.grant,scope),false);
});


for(const boundary of ["lock","session","actor","context","membership","occurrence"] as const)
 test(`F1 original query is pinned across ${boundary} await, including transient alternate restore`,async()=>{
 // what_bug_this_catches: canonical query loses real authority, an alternate query supplies it once and restores original function before final provenance checks.
 const f=fixture(),base=f.tx.query;let armed=true,alternateCalls=0;
 const missing=(sql:string)=>boundary==="lock"?sql.includes("FROM identity_session"):boundary==="session"?sql.includes("seats_authorize"):
  boundary==="actor"?sql.includes("membership_revision"):boundary==="context"?sql.includes("membership_revision"):
  boundary==="membership"?sql.includes("SELECT occurrence_id::text FROM occurrence"):sql.includes("seats_read_member_session_factor");
 const trigger=(sql:string)=>boundary==="lock"?sql.includes("seats_lock_current_authority"):boundary==="session"?sql.includes("FROM identity_session"):
  boundary==="actor"?sql.includes("seats_authorize"):boundary==="context"?sql.includes("seats_set_context"):
  boundary==="membership"?sql.includes("membership_revision"):sql.includes("SELECT occurrence_id::text FROM occurrence");
 const original:Tx["query"]=async function<T extends Record<string,unknown>>(sql:string,args:readonly unknown[]=[]):Promise<T[]>{
  const rows=missing(sql)?[]:await base.call(f.tx,sql,args);
  if(armed&&trigger(sql))f.tx.query=alternate;
  return rows as T[];
 };
 const alternate:Tx["query"]=async function<T extends Record<string,unknown>>(sql:string,args:readonly unknown[]=[]):Promise<T[]>{
  alternateCalls++;f.tx.query=original;return await base.call(f.tx,sql,args) as T[];
 };
 f.tx.query=original;
 const scope:PurposeScope={tenantId:tenant,purpose:"offer-own",occurrenceId:occurrence};
 const result=await authorizeCurrentPurpose(f.tx,f.identity,scope);
 assert.equal(result.ok,false);assert.equal(alternateCalls,0,"no authority SQL may invoke the transient substitute");
 // Keep legitimate positives independent of the intentionally missing source.
 armed=false;f.tx.query=base;assert.equal((await authorizeCurrentPurpose(f.tx,f.identity,scope)).ok,true);
});

test("F1 Tx query accessor cannot choose a different authority reader at a call site",async()=>{
 // what_bug_this_catches: alternating getter returns original for checks and forged reader for a protected query.
 const f=fixture(),query=f.tx.query;let reads=0;
 Object.defineProperty(f.tx,"query",{enumerable:true,configurable:true,get(){reads++;return query;}});
 assert.equal((await authorizeCurrentPurpose(f.tx,f.identity,{tenantId:tenant,purpose:"calendar-read"})).ok,false);
 assert.equal(reads,0);assert.equal(f.log.length,0);
});
