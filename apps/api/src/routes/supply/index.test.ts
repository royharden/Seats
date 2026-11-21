/** Fastify injection and scripted Pool/auth boundaries only. No listener/SDK/PG proof. */
import test from "node:test";
import assert from "node:assert/strict";
import Fastify, { type FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { createAuthContext, type AuthContextOptions } from "../../platform/session.ts";
import { registerSupplyRoutes, type SupplyRequestContext, type SupplyRouteDeps } from "./index.ts";
import { ScriptTx,actor,actorId,tenant,occurrence,clock,ports,envelope } from "../../../../../packages/domain/supply/test/offer-fixture.ts";

const user="70000000-0000-4000-8000-000000000001",sessionId="80000000-0000-4000-8000-000000000001";
async function harness(){
  const tx=new ScriptTx();
  const identity={userId:user,sessionId};
  const state={session:true,current:true,csrf:true,live:true,member:true,factorPresent:true,person:actorId,loseCommit:false,failFinal:false,expireDuringFinalPurpose:false,commit:0,
    release:[] as unknown[],queries:[] as string[],sessionParams:[] as Array<readonly unknown[]>,fences:0,factoryCalls:0,
    request:null as FastifyRequest|null,factory:null as Readonly<SupplyRequestContext>|null,
    onResolve:undefined as (()=>void|Promise<void>)|undefined,onWard:undefined as (()=>void|Promise<void>)|undefined,
    duringTiming:undefined as (()=>void|Promise<void>)|undefined};
  type Snapshot=Pick<ScriptTx,"version"|"input"|"offers"|"reservations"|"legs"|"outbox"|"receipts"|"storedRideAlongs">;
  let before:Snapshot|undefined;
  let databaseMillis=clock.now().getTime();
  const observeClock=()=>new Date(databaseMillis++).toISOString();
  const client={async query(sql:string,params:readonly unknown[]=[]){
    state.queries.push(sql);
    if(sql==="BEGIN"){
      before=structuredClone({version:tx.version,input:tx.input,offers:tx.offers,reservations:tx.reservations,legs:tx.legs,
        outbox:tx.outbox,receipts:tx.receipts,storedRideAlongs:tx.storedRideAlongs});return {rows:[]};
    }
    if(sql==="ROLLBACK"){if(before)Object.assign(tx,structuredClone(before));before=undefined;return {rows:[]};}
    if(sql==="COMMIT"){state.commit++;before=undefined;if(state.loseCommit)throw new Error("Lost COMMIT response after possible apply");return {rows:[]};}
    // Actual purpose helper executes against scripted canonical session rows.
    if(sql.includes("seats_lock_current_authority"))return {rows:[{locked:true}]};
    if(sql.includes("FROM identity_session")){
      state.sessionParams.push(params);
      if(state.failFinal && tx.outbox.length>0)throw new Error("scripted final session storage failure");
      return {rows:state.live && params[0]===sessionId && params[1]===user?[{id:sessionId,user_id:user,expires_at:"2026-10-20T00:00:00Z"}]:[]};
    }
    if(sql.includes("seats_authorize"))return {rows:[{person_id:state.person,tenant_id:tenant,capabilities:state.member?["member"]:[]}]};
    if(sql.includes("seats_set_context"))return {rows:[]};
    if(sql.includes("member-session:source-start"))return {rows:[{observed_at:observeClock()}]};
    if(sql.includes("seats_read_member_session_factor")){
      assert.deepEqual(params,[sessionId,user,tenant],"factor lookup uses the original session, user and ward");
      if(!state.factorPresent || !state.live)return {rows:[]};
      // Expire after observing a valid final factor; the last live-session check must catch it.
      if(state.expireDuringFinalPurpose && state.sessionParams.length===2)state.live=false;
      return {rows:[{session_id:sessionId,user_id:user,tenant_id:tenant,principal_id:state.person,
        session_kind:"individual",companionship_id:null,factor_generation:null,verification_id:null,
        acting_occupant_id:null,credential_version:null,authority_revision:"a".repeat(64),
        observed_at:observeClock(),valid_until:"2026-10-19T00:00:00Z",checked_at:observeClock(),
        source_ref:"assisted24:member-session:individual:"+state.person,
        actor_role:"seats_app",login_role:"seats_app",isolation:"read committed"}]};
    }
    if(sql.includes("membership_revision")){
      return {rows:[{capabilities:state.member?["member"]:[],version:tx.version,membership_revision:"1"}]};
    }
    if(sql.includes("SELECT occurrence_id::text FROM occurrence"))return {rows:[{occurrence_id:occurrence}]};
    return {rows:await tx.query(sql,params)};
  },release(discard?:unknown){state.release.push(discard);}};
  const pool={async connect(){return client;}} as unknown as Pool;
  const auth=createAuthContext({auth:null as unknown as AuthContextOptions["auth"],publicOrigin:"https://seats.invalid",secret:"scripted-local-test-only",
    resolver:{async resolve(){await state.onResolve?.();return state.session?identity:null;},async current(received,identity){
      state.fences++;assert.ok(received);assert.equal(state.queries.at(-1),"BEGIN","no protected read or context before current session fence");
      await state.onWard?.();
      return state.current?identity:null;}}});
  const probePorts={...ports,timing:async(...args:Parameters<typeof ports.timing>)=>{
    if(state.factory)assert.equal(args[0],state.factory.tx,"factory and domain share the exact Tx");
    await state.duringTiming?.();return ports.timing(...args);
  }};
  // Keep the old static field ONLY in this harness so the same regressions can
  // run against frozen008. New production route must ignore it and require the factory.
  const deps={pool,clock,auth,supply:probePorts,supplyForRequest:async(context:Readonly<SupplyRequestContext>)=>{
    state.factoryCalls++;state.factory=context;return probePorts;
  }};
  const app=Fastify();app.addHook("preHandler",async request=>{state.request=request;});
  await app.register(registerSupplyRoutes,deps);await app.ready();
  const headers=()=>({host:"seats.invalid",origin:"https://seats.invalid","content-type":"application/json","x-seats-ward":tenant,"x-seats-csrf":state.csrf?auth.csrfToken({userId:user,sessionId}):"wrong"});
  return {tx,state,identity,deps,app,send:(body:unknown=envelope())=>app.inject({method:"POST",url:"/v1/supply/offers",headers:headers(),payload:JSON.stringify(body)}),headers};
}

test("real route registration uses canonical ward fence before command, successful receipt after COMMIT",async()=>{
  const h=await harness();try{const reply=await h.send();assert.equal(reply.statusCode,201);assert.equal(reply.json().family,"committed");
    assert.equal(reply.headers["cache-control"],"no-store");assert.equal(h.state.fences,1);assert.equal(h.state.commit,1);assert.equal(h.state.release.length,1);
    assert.equal(h.tx.reservations.length,4);assert.equal(h.tx.outbox.length,1);
    assert.ok(h.state.queries.indexOf("BEGIN")<h.state.queries.findIndex(q=>q.includes("supply:current-facts")));
  }finally{await h.app.close();}
});
test("malformed input, anonymous, bad CSRF, ward mismatch and revoked current session create no offer",async()=>{
  for(const mode of ["malformed","anonymous","csrf","ward","revoked"]){const h=await harness();try{
    if(mode==="anonymous")h.state.session=false;if(mode==="csrf")h.state.csrf=false;if(mode==="revoked")h.state.current=false;
    const e=envelope();if(mode==="ward")e.tenant_context="90000000-0000-4000-8000-000000000001";
    const reply=await h.send(mode==="malformed"?{payload:{}}:e);
    assert.equal(reply.statusCode,mode==="malformed"?422:mode==="anonymous"?401:403,mode);
    assert.equal(h.tx.reservations.length,0);assert.equal(h.tx.receipts.size,0);assert.equal(reply.headers["cache-control"],"no-store");
    if(["malformed","anonymous","csrf"].includes(mode))assert.equal(h.state.queries.length,0);
  }finally{await h.app.close();}}
});
test("lost COMMIT response returns neutral uncertainty, discards client and never automatically replays",async()=>{
  const h=await harness();try{h.state.loseCommit=true;const reply=await h.send();
    assert.equal(reply.statusCode,503);assert.deepEqual(reply.json(),{family:"temporarily_unavailable"});
    assert.equal(h.state.commit,1);assert.equal(h.state.release.length,1);assert.equal(h.state.release[0],true);
    assert.equal(h.tx.offers.length,1);assert.equal(h.tx.reservations.length,4);assert.equal(h.tx.receipts.size,1);
    assert.equal(h.state.queries.filter(q=>q.includes("supply:insert-offer")).length,1);
    assert.ok(!reply.body.includes("Lost COMMIT"));
    // Only an explicit retry of the *same* command can resolve the receipt.
    h.state.loseCommit=false;const retry=await h.send();assert.equal(retry.statusCode,200);assert.equal(retry.json().family,"already_applied");
    assert.equal(h.tx.reservations.length,4);assert.equal(h.tx.outbox.length,1);
  }finally{await h.app.close();}
});
test("own GET uses safe current versions, independent legs and no private contact data",async()=>{
  const h=await harness();try{await h.send();const reply=await h.app.inject({url:`/v1/supply/self?occurrenceId=${occurrence}`,headers:h.headers()});
    assert.equal(reply.statusCode,200);const body=reply.json();assert.equal(body.tenantVersion,8);assert.equal(body.inputVersion,"3");
    assert.deepEqual(body.offers[0].legs,["outbound","return"]);assert.ok(!reply.body.includes("consent_state"));assert.equal(h.state.fences,2);
  }finally{await h.app.close();}
});

for(const phase of ["session resolve","ward await"] as const)test(`validated save payload is privately captured before ${phase}`,async()=>{
  const h=await harness();try{
    const mutate=()=>{
      const body=h.state.request!.body as ReturnType<typeof envelope>;
      const payload=body.payload as {occurrence_id:string;legs:string[];start_point:string;show_phone_on_day:boolean};
      payload.occurrence_id="40000000-0000-4000-8000-000000000099";
      // Still schema-valid, including both declared leg families. A second
      // validation of the mutated raw object must not change the admitted command.
      payload.legs.splice(0,2,"return","outbound");payload.start_point="changed during auth await";payload.show_phone_on_day=true;
    };
    if(phase==="session resolve")h.state.onResolve=mutate;else h.state.onWard=mutate;
    const reply=await h.send();assert.equal(reply.statusCode,201);
    const insert=h.tx.log.find(q=>q.sql.includes("supply:insert-offer"))!;
    assert.equal(insert.params[2],occurrence,"authorized occurrence is the written occurrence");
    assert.equal(insert.params[6],false);assert.equal(insert.params[9],"Synthetic Riverside origin");
    assert.deepEqual(h.tx.offers[0]!.legs.sort(),["outbound","return"]);
    const checked=h.state.queries.filter(q=>q.includes("SELECT occurrence_id::text FROM occurrence"));
    assert.equal(checked.length,2,"admission and final purpose both check the captured occurrence");
  }finally{await h.app.close();}
});

test("withdraw uses captured validated offer and occurrence after path check across ward await",async()=>{
  const h=await harness();try{
    const saved=await h.send();assert.equal(saved.statusCode,201);assert.equal(saved.json().family,"committed");
    const offerId=saved.json().offerId as string;assert.ok(offerId);
    h.state.onWard=()=>{
      const body=h.state.request!.body as ReturnType<typeof envelope>;
      const payload=body.payload as {offer_id:string;occurrence_id:string};
      payload.offer_id="50000000-0000-4000-8000-000000000099";
      payload.occurrence_id="40000000-0000-4000-8000-000000000099";
    };
    const reply=await h.app.inject({method:"POST",url:`/v1/supply/offers/${offerId}/withdraw`,headers:h.headers(),payload:JSON.stringify({
      command_id:"50000000-0000-4000-8000-000000000002",tenant_context:tenant,expected_version:8,payload:{offer_id:offerId,occurrence_id:occurrence}})});
    assert.equal(reply.statusCode,201);assert.equal(h.tx.offers[0]!.status,"withdrawn");
    const write=h.tx.log.find(q=>q.sql.includes("supply:withdraw"))!;assert.equal(write.params[1],offerId);
    assert.equal(h.state.factoryCalls,2);assert.equal(h.state.factory!.purpose.occurrenceId,occurrence);
  }finally{await h.app.close();}
});

test("factory receives exact same Tx, immutable original session and genuine purpose; own stream advance permits commit",async()=>{
  const h=await harness();try{
    const reply=await h.send();assert.equal(reply.statusCode,201);assert.equal(h.state.factoryCalls,1);
    const context=h.state.factory!;assert.ok(context);assert.ok(Object.isFrozen(context));
    assert.ok(Object.isFrozen(context.session));assert.deepEqual(context.session,{userId:user,sessionId});
    assert.ok(Object.isFrozen(context.actor));assert.ok(Object.isFrozen(context.actor.capabilities));
    assert.equal(context.actor.actorId,actorId);assert.equal(context.actor.tenantId,tenant);
    assert.equal(context.purpose.purpose,"offer-own");assert.equal(context.purpose.principalId,actorId);
    assert.equal(context.purpose.occurrenceId,occurrence);assert.equal(context.purpose.tenantVersion,"7");
    assert.equal(h.tx.version,8);assert.equal(h.state.sessionParams.length,3);
    const lastIndex=(text:string)=>Math.max(...h.state.queries.map((q,i)=>q.includes(text)?i:-1));
    const finalRead=lastIndex("FROM identity_session");
    assert.ok(finalRead>lastIndex("INSERT INTO command_receipt"));
    assert.ok(finalRead<h.state.queries.indexOf("COMMIT"));
  }finally{await h.app.close();}
});

test("missing request factory fails closed even when an old static supply object is present",async()=>{
  const h=await harness();try{
    delete (h.deps as Partial<SupplyRouteDeps>).supplyForRequest;
    const reply=await h.send();assert.equal(reply.statusCode,503);assert.equal(h.state.commit,0);
    assert.equal(h.tx.receipts.size,0);assert.equal(h.tx.offers.length,0);assert.equal(h.state.queries.at(-1),"ROLLBACK");
  }finally{await h.app.close();}
});

function noAttemptedEffects(h:Awaited<ReturnType<typeof harness>>){
  assert.equal(h.tx.offers.length,0);assert.equal(h.tx.reservations.length,0);assert.equal(h.tx.legs.length,0);
  assert.equal(h.tx.outbox.length,0);assert.equal(h.tx.receipts.size,0);assert.equal(h.tx.storedRideAlongs.length,0);
  assert.equal(h.tx.version,7);assert.equal(h.tx.input,2);assert.equal(h.state.commit,0);
  assert.equal(h.state.queries.at(-1),"ROLLBACK");
}
for(const mode of ["expiry during timing await","expiry after writes","expiry during final purpose reads","membership revoked after writes","person remapped after writes","final storage failure"] as const)
  test(`final original-session offer-own check rolls back all effects: ${mode}`,async()=>{
    const h=await harness();try{
      if(mode==="expiry during timing await")h.state.duringTiming=async()=>{await Promise.resolve();h.state.live=false;};
      else if(mode==="expiry during final purpose reads")h.state.expireDuringFinalPurpose=true;
      else h.tx.onQuery=sql=>{if(sql.includes("INSERT INTO domain_outbox")){
        if(mode==="expiry after writes")h.state.live=false;
        if(mode==="membership revoked after writes")h.state.member=false;
        if(mode==="person remapped after writes")h.state.person="20000000-0000-4000-8000-000000000099";
        if(mode==="final storage failure")h.state.failFinal=true;
      }};
      const reply=await h.send();assert.equal(reply.statusCode,mode==="final storage failure"?503:403);
      assert.deepEqual(reply.json(),{family:mode==="final storage failure"?"temporarily_unavailable":"forbidden"});
      assert.ok(h.tx.log.some(q=>q.sql.includes("supply:insert-offer")),"control reached attempted writes");
      assert.ok(h.tx.log.some(q=>q.sql.includes("INSERT INTO command_receipt")),"late denial must undo receipt too");
      assert.ok(h.tx.log.some(q=>q.sql.includes("INSERT INTO domain_outbox")),"late denial must undo outbox too");
      if(mode==="expiry during final purpose reads")assert.deepEqual(h.state.sessionParams,[[sessionId,user],[sessionId,user],[sessionId,user]]);
      noAttemptedEffects(h);assert.equal(reply.headers["cache-control"],"no-store");
    }finally{await h.app.close();}
  });

for(const revoke of [false,true])test(`cached session mutation cannot substitute a different original identity (original revoked=${revoke})`,async()=>{
  const h=await harness();try{
    h.tx.onQuery=sql=>{if(sql.includes("INSERT INTO domain_outbox")){
      h.identity.userId="70000000-0000-4000-8000-000000000099";
      h.identity.sessionId="80000000-0000-4000-8000-000000000099";
      if(revoke)h.state.live=false;
    }};
    const reply=await h.send();assert.equal(reply.statusCode,revoke?403:201);
    assert.deepEqual(h.state.sessionParams,revoke?[[sessionId,user],[sessionId,user]]:[[sessionId,user],[sessionId,user],[sessionId,user]],
      "admission, final purpose and final clock fence use original primitives");
    assert.deepEqual(h.state.factory!.session,{userId:user,sessionId});if(revoke)noAttemptedEffects(h);
  }finally{await h.app.close();}
});

test("own GET suppresses private result when original session expires during protected read",async()=>{
  const h=await harness();try{
    await h.send();const committed=structuredClone({offers:h.tx.offers,version:h.tx.version,input:h.tx.input,receipts:h.tx.receipts});
    h.tx.onQuery=sql=>{if(sql.includes("supply:own-offers"))h.state.live=false;};
    const reply=await h.app.inject({url:`/v1/supply/self?occurrenceId=${occurrence}`,headers:h.headers()});
    assert.equal(reply.statusCode,403);assert.deepEqual(reply.json(),{family:"forbidden"});
    assert.ok(!reply.body.includes("vehicleId"));assert.equal(h.state.queries.at(-1),"ROLLBACK");assert.equal(h.state.commit,1);
    assert.deepEqual({offers:h.tx.offers,version:h.tx.version,input:h.tx.input,receipts:h.tx.receipts},committed);
  }finally{await h.app.close();}
});

test("withdraw expiry after effects rolls back status, versions, receipt and outbox while preserving saved offer",async()=>{
  const h=await harness();try{
    const saved=await h.send();assert.equal(saved.statusCode,201);assert.equal(saved.json().family,"committed");
    const offerId=saved.json().offerId as string;assert.ok(offerId);
    h.tx.onQuery=sql=>{if(sql.includes("supply:withdraw"))h.state.live=false;};
    const reply=await h.app.inject({method:"POST",url:`/v1/supply/offers/${offerId}/withdraw`,headers:h.headers(),payload:JSON.stringify({
      command_id:"50000000-0000-4000-8000-000000000002",tenant_context:tenant,expected_version:8,payload:{offer_id:offerId,occurrence_id:occurrence}})});
    assert.equal(reply.statusCode,403);assert.equal(h.tx.offers[0]!.status,"confirmed");assert.equal(h.tx.version,8);assert.equal(h.tx.input,3);
    assert.equal(h.tx.receipts.size,1);assert.equal(h.tx.outbox.length,1);assert.equal(h.tx.reservations.length,4);
    assert.equal(h.state.commit,1);assert.equal(h.state.queries.at(-1),"ROLLBACK");
  }finally{await h.app.close();}
});

test("a missing individual factor after the offer write rolls back the original request",async()=>{
  const h=await harness();try{
    h.tx.onQuery=sql=>{if(sql.includes("INSERT INTO domain_outbox"))h.state.factorPresent=false;};
    const reply=await h.send();
    assert.equal(reply.statusCode,403);assert.deepEqual(reply.json(),{family:"forbidden"});
    assert.equal(h.state.queries.filter(sql=>sql.includes("seats_read_member_session_factor")).length,2);
    assert.ok(h.tx.log.some(q=>q.sql.includes("INSERT INTO command_receipt")));
    noAttemptedEffects(h);
  }finally{await h.app.close();}
});
