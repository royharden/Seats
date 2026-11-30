/** Fastify.inject with SCRIPTED AuthContext/SQL/service/rate boundaries. Separate pure prepare control; no actual canonical SDK/SQL/roles/OTP/browser proof. */
import assert from "node:assert/strict";
import {test} from "node:test";
import Fastify from "fastify";
import type {ReadinessDeps} from "./readiness.ts";
import {registerAccountReadinessRoutes,currentAuthorizedOccurrences} from "./readiness.ts";
import {withTransaction,type Tx} from "@seats/db";
import {prepareAccountEntry,accountEntryResponse} from "@seats/auth";
import {MEMBER_SESSION_FACTOR_SQL,MEMBER_SESSION_START_SQL} from "../../../../../packages/domain/auth/src/member-session-factor.ts";
const NOW="2026-10-17T12:00:00Z";
const USER="10000000-0000-4000-8000-000000000010",SESSION="10000000-0000-4000-8000-000000000011";
const PERSON="10000000-0000-4000-8000-000000000012",WARD="10000000-0000-4000-8000-000000000001";
const CHILD="10000000-0000-4000-8000-000000000013";
async function harness(){
 const app=Fastify();const state={own:null as "waiting"|"approved"|"declined"|null,ownJoinReads:[] as unknown[][],known:false,live:true,leader:false,signedIn:true,waiting:true,childAge18:false,queries:[] as string[],enqueued:[] as unknown[],decisions:0,committed:false,sessionReads:0,currentReads:0,currentUser:USER,approved:false,serviceBegins:[] as unknown[],gateCalls:0,gate:"allow" as "allow"|"deny",currentTxs:[] as Tx[],identityReads:[] as unknown[][]};
 const deps:ReadinessDeps={clock:{now:()=>new Date("2026-10-17T12:00:00Z")},
  auth:{session:async()=>{state.sessionReads++;return state.signedIn?{userId:USER,sessionId:SESSION}:null;},
    currentSession:async tx=>{state.currentReads++;state.currentTxs.push(tx);assert.equal(state.queries.at(-1),"BEGIN","scripted currentSession must be first after BEGIN");return state.signedIn&&state.live?{userId:state.currentUser,sessionId:SESSION}:null;},csrfAllows:r=>r.method==="GET"||r.headers.origin==="http://seats.test",
    ward:async(tx,request)=>{const current=await deps.auth.currentSession(tx,request);return current?{ok:true,actor:{actorId:PERSON,tenantId:WARD,capabilities:state.leader?["member","super-leader"]:["member"]}}:{ok:false,status:403,body:{family:"forbidden"}};}},
  // SCRIPTED trusted service/gate boundaries; no real challenge/SDK/limiter proof.
  entry:{begin:async input=>{state.serviceBegins.push(input);return input.flow==="signin"&&!state.known?null:{status:"code-requested",challengeId:"20000000-0000-4000-8000-000000000001"};},verify:async()=>({outcome:"unavailable",cookies:[]})},
  rateGate:{consume:async()=>{state.gateCalls++;return state.gate;}},
  pool:{connect:async()=>({release(){},query:async(sql:string,params:unknown[]=[])=>{
   state.queries.push(sql);let rows:unknown[]=[];
   if(sql==="BEGIN")state.committed=false;else if(sql==="COMMIT")state.committed=true;
   else if(sql==="ROLLBACK"||sql.includes("seats_set_context"))rows=[];
   else if(sql.includes("FROM identity_user")){state.identityReads.push(params);rows=state.known?[{id:USER}]:[];}
   else if(sql.includes("seats_people_join_status"))rows=state.approved?[{tenant_id:WARD,request_id:CHILD,state:"approved"}]:[];
   else if(sql.includes("set_config('seats.tenant_id'"))rows=[];
   else if(sql.includes("FROM join_request")&&sql.includes("FOR UPDATE"))rows=[{given_name:"Synthetic",birth_date:"1980-01-01",phone:"+15555550101",person_id:PERSON,decided_by:PERSON,state:"approved"}];
   else if(sql.includes("seats_people_own_join")){state.ownJoinReads.push(params);rows=state.own?[{tenant_id:WARD,request_id:CHILD,state:state.own}]:[];}
   // The one member-session classification every purpose-guarded route reads (individual account).
   else if(sql===MEMBER_SESSION_START_SQL)rows=[{observed_at:NOW}];
   else if(sql===MEMBER_SESSION_FACTOR_SQL)rows=state.live?[{session_id:SESSION,user_id:USER,tenant_id:WARD,principal_id:PERSON,session_kind:"individual",
     companionship_id:null,factor_generation:null,verification_id:null,acting_occupant_id:null,credential_version:null,authority_revision:"a".repeat(64),
     source_ref:"assisted24:member-session:individual:"+PERSON,observed_at:NOW,checked_at:NOW,valid_until:"2026-10-19T00:00:00Z",
     actor_role:"seats_app",login_role:"seats_app",isolation:"read committed"}]:[];
   else if(sql.includes("seats_lock_current_authority"))rows=[{locked:state.live}];
   else if(sql.includes("FROM identity_session"))rows=state.live?[{id:SESSION,user_id:USER,expires_at:"2026-10-19T00:00:00Z"}]:[];
   else if(sql.includes("seats_authorize"))rows=[{person_id:PERSON,tenant_id:WARD,capabilities:state.leader?["member","super-leader"]:["member"]}];
   else if(sql.includes("FROM membership m"))rows=[{capabilities:state.leader?["member","super-leader"]:["member"],version:1,membership_revision:"7"}];
   else if(sql.includes("SELECT timezone"))rows=[{timezone:"America/New_York"}];
   else if(sql.includes("FROM people_profile"))rows=[{person_id:params[0],given_name:"Synthetic",birth_date:params[0]===CHILD?(state.childAge18?"2008-10-16":"2010-01-01"):"1980-01-01",sex:"female",car_seat_need:"none",account_state:params[0]===CHILD?"record":"claimed",revision:4}];
   else if(sql.includes("count(*)")&&sql.includes("guardian_link"))rows=[{n:1}];
   else if(sql.includes("FROM guardian_link"))rows=[{link_id:CHILD,notices_on:true}];
   else if(sql.includes("UPDATE join_request")){assert.match(sql,/state = 'waiting'/);if(state.waiting){state.waiting=false;state.decisions++;rows=[{request_id:CHILD}];}}
   else throw Error("unexpected SQL");return{rows};
  }})} as unknown as ReadinessDeps["pool"]};
 await app.register(registerAccountReadinessRoutes,deps);
 // Separate actual pure/domain preparation over SCRIPTED Tx, not facade/backend proof.
 const prepare=async(input:{flow:"signup"|"signin";phone:string})=>{
  const intent=await withTransaction(deps.pool,tx=>prepareAccountEntry(tx,input));
  assert.ok(state.committed,"external enqueue only after transaction commit");
  if(intent)state.enqueued.push(intent);return intent;
 };
 return{app,state,prepare};
}
test("HTTP signup/signin delegates SCRIPTED service with neutral known/unknown shape and no membership effects",async()=>{
 const h=await harness();try{
  for(const known of [false,true])for(const flow of ["signup","signin"]){h.state.known=known;
   const r=await h.app.inject({method:"POST",url:"/v1/account-entry/start",headers:{origin:"http://seats.test"},payload:{flow,phone:"+15555550101"}});
   assert.equal(r.statusCode,200);assert.equal(r.headers["cache-control"],"no-store, private");assert.deepEqual(Object.keys(r.json()).sort(),["challengeId","status"]);
   assert.doesNotMatch(r.body,/10000000|1555555|existing|allowAccount/);
   assert.deepEqual(h.state.serviceBegins.at(-1),{flow,phone:"+15555550101"});
  }
  assert.equal(h.state.gateCalls,4);assert.equal(h.state.queries.length,0,"facade does not perform the former inline lookup");
  assert.equal(h.state.enqueued.length,0,"stubbed service is not real postcommit dispatch");
  assert.ok(h.state.queries.every(sql=>!sql.startsWith("INSERT")),"OTP initiation never creates person/link/membership/consent");
 }finally{await h.app.close();}
});
test("pure prepareAccountEntry uses actual lookup logic over SCRIPTED rows and dispatch intent follows scriptedCOMMIT",async()=>{
 const h=await harness();try{
  for(const known of [false,true])for(const flow of ["signup","signin"]){h.state.known=known;
   const intent=await h.prepare({flow:flow as "signup"|"signin",phone:"+15555550101"});assert.ok(intent);
   const internal=h.state.enqueued.at(-1) as {requestOtp:boolean;allowAccountCreation:boolean};assert.equal(internal.requestOtp,flow==="signup"||known);assert.equal(internal.allowAccountCreation,flow==="signup"&&!known);
   assert.deepEqual(Object.keys(accountEntryResponse(intent)).sort(),["challengeId","status"]);
   assert.equal(h.state.queries.at(-1),"COMMIT");
  }
  assert.equal(h.state.identityReads.length,4);assert.ok(h.state.identityReads.every(params=>params[0]==="+15555550101"));
  assert.ok(h.state.queries.every(sql=>!sql.startsWith("INSERT")),"OTP initiation never creates person/link/membership/consent");
 }finally{await h.app.close();}
});
test("unknown actorId DTO is422 before auth/gate/service/SQL and cannot start entry",async()=>{
 const h=await harness();try{
  for(const flow of ["signup","signin"]){const r=await h.app.inject({method:"POST",url:"/v1/account-entry/start",headers:{origin:"http://seats.test"},payload:{flow,phone:"+15555550101",actorId:CHILD}});
   assert.equal(r.statusCode,422);assert.deepEqual(r.json(),{error:"entry_unavailable"});
  }
  assert.equal(h.state.sessionReads,0);assert.equal(h.state.gateCalls,0);assert.equal(h.state.serviceBegins.length,0);assert.equal(h.state.queries.length,0);
 }finally{await h.app.close();}
});
test("denied SCRIPTED rate gate returns neutral start without entry effects",async()=>{
 const h=await harness();h.state.gate="deny";try{
  const r=await h.app.inject({method:"POST",url:"/v1/account-entry/start",headers:{origin:"http://seats.test"},payload:{flow:"signin",phone:"+15555550101"}});
  assert.equal(r.statusCode,200);assert.deepEqual(Object.keys(r.json()).sort(),["challengeId","status"]);
  assert.equal(h.state.serviceBegins.length,0);assert.equal(h.state.queries.length,0);assert.equal(h.state.enqueued.length,0);
 }finally{await h.app.close();}
});
test("accept-join consumes currentSession identity from suppliedTx, not preflight identity",async()=>{
 const h=await harness();h.state.approved=true;h.state.currentUser=CHILD;try{
  const r=await h.app.inject({method:"POST",url:"/v1/account-entry/accept-join",headers:{origin:"http://seats.test"},payload:{statusToken:"synthetic",roles:{rider:true,driver:false}}});
  assert.equal(r.statusCode,422,"scripted current identity has no verified phone; no join effect");
  assert.equal(h.state.currentReads,1);assert.equal(h.state.currentTxs.length,1);
  assert.deepEqual(h.state.identityReads,[[CHILD]],"actual domain verifiedPhone sees current returned user, not preflight USER");
  assert.ok(h.state.queries.every(sql=>!sql.startsWith("INSERT")&&!sql.startsWith("UPDATE")));
 }finally{await h.app.close();}
});

test("accept-join rejects stale stored session and CSRF before any enrollment effects",async()=>{
 const h=await harness();try{
  const req={method:"POST" as const,url:"/v1/account-entry/accept-join",payload:{statusToken:"synthetic",roles:{rider:true,driver:false}}};
  const csrf=await h.app.inject(req);assert.equal(csrf.statusCode,403);assert.equal(h.state.queries.length,0);
  h.state.live=false;const stale=await h.app.inject({...req,headers:{origin:"http://seats.test"}});assert.equal(stale.statusCode,403);
  assert.ok(h.state.queries.every(sql=>!sql.includes("join_request")&&!sql.includes("seats_people_join_status")));
  assert.equal(stale.headers["cache-control"],"no-store");
 }finally{await h.app.close();}
});
test("own-join answers only the current session's own open request, by server lookup, with CSRF",async()=>{
 const h=await harness();h.state.currentUser=CHILD;try{
  const req={method:"POST" as const,url:"/v1/account-entry/own-join",payload:{}};
  assert.equal((await h.app.inject(req)).statusCode,403,"no CSRF origin");assert.equal(h.state.queries.length,0);
  const ask=async()=>{const r=await h.app.inject({...req,headers:{origin:"http://seats.test"}});return{status:r.statusCode,body:r.json(),cache:r.headers["cache-control"]};};
  const none=await ask();assert.equal(none.status,200);assert.equal(none.body.value.state,"none");assert.equal(none.cache,"no-store");
  h.state.own="waiting";assert.deepEqual((await ask()).body,{value:{state:"waiting",message:"Waiting for approval"}});
  h.state.own="approved";assert.equal((await ask()).body.value.state,"approved");
  // A state the reader should never return is not passed on as an open request.
  h.state.own="declined";assert.equal((await ask()).body.value.state,"none");
  assert.ok(h.state.ownJoinReads.length===4&&h.state.ownJoinReads.every(p=>p.length===1&&p[0]===CHILD),"asked for the current session user only, never a body field");
  assert.ok(h.state.queries.every(sql=>!sql.startsWith("INSERT")&&!sql.startsWith("UPDATE")&&!sql.includes("FROM join_request")));
  assert.doesNotMatch(JSON.stringify((await ask()).body),/Synthetic|1555555|1980|10000000/);
  h.state.live=false;const stale=await h.app.inject({...req,headers:{origin:"http://seats.test"}});assert.equal(stale.statusCode,403);
 }finally{await h.app.close();}
});
test("accept-join without a token takes the session's own approved request and still demands its verified number",async()=>{
 const h=await harness();h.state.currentUser=CHILD;try{
  const req={method:"POST" as const,url:"/v1/account-entry/accept-join",headers:{origin:"http://seats.test"},payload:{roles:{rider:true,driver:false}}};
  h.state.own="waiting";const waiting=await h.app.inject(req);assert.equal(waiting.statusCode,404,"a waiting request cannot be accepted");
  assert.ok(h.state.queries.every(sql=>!sql.includes("FROM join_request")));
  h.state.own="approved";const r=await h.app.inject(req);
  assert.equal(r.statusCode,422,"scripted current identity has no verified phone; no join effect");
  assert.deepEqual(h.state.ownJoinReads,[[CHILD],[CHILD]]);assert.deepEqual(h.state.identityReads,[[CHILD]]);
  assert.ok(h.state.queries.every(sql=>!sql.includes("seats_people_join_status")),"the token reader is not used");
  assert.ok(h.state.queries.every(sql=>!sql.startsWith("INSERT")&&!sql.startsWith("UPDATE")));
  for(const statusToken of ["",7,null,"x".repeat(257)])assert.equal((await h.app.inject({...req,payload:{statusToken,roles:{rider:true,driver:false}}})).statusCode,422);
 }finally{await h.app.close();}
});
test("approval uses current superleader only; repeated approval has one stored effect",async()=>{
 const h=await harness();try{
  const req={method:"POST" as const,url:`/v1/account-entry/join-requests/${CHILD}/decision`,headers:{origin:"http://seats.test"},payload:{approve:true,capabilities:["super-leader"]}};
  assert.equal((await h.app.inject(req)).statusCode,403);assert.equal(h.state.decisions,0);
  h.state.leader=true;assert.equal((await h.app.inject(req)).statusCode,200);assert.equal((await h.app.inject(req)).statusCode,404);assert.equal(h.state.decisions,1);
 }finally{await h.app.close();}
});
test("facts editor reads only current managed records; guardian loses record control at18",async()=>{
 const h=await harness();try{
  const own=await h.app.inject({url:`/v1/people/${PERSON}/facts`});assert.equal(own.statusCode,200);assert.equal(own.json().value.revision,4);
  const minor=await h.app.inject({url:`/v1/people/${CHILD}/facts`});assert.equal(minor.statusCode,200);
  h.state.childAge18=true;const adult=await h.app.inject({url:`/v1/people/${CHILD}/facts`});assert.equal(adult.statusCode,404);assert.doesNotMatch(adult.body,/Synthetic|2008|birthDate|revision/);
 }finally{await h.app.close();}
});
test("calendar audience uses current context and actual requester/offer relations, not actor capabilities",async()=>{
 const tx:Tx={async query<T extends Record<string,unknown>>(sql:string){
  assert.match(sql,/requested_by=m.person_id/);assert.match(sql,/driver_person_id=m.person_id/);
  assert.match(sql,/'super-leader'=ANY\(m.capabilities\)/);assert.match(sql,/current_setting\('seats.actor_id'/);
  return[] as T[];
 }};
 assert.deepEqual(await currentAuthorizedOccurrences(tx,{tenantId:WARD,actorId:PERSON,capabilities:["super-leader"]},"2026-10-17","2026-10-18"),[]);
 assert.equal(await currentAuthorizedOccurrences(tx,{tenantId:WARD,actorId:PERSON,capabilities:[]},"2026-02-31","2026-03-01"),null);
});
