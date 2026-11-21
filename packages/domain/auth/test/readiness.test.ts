/** Scripted SQL decision controls, not actual PostgreSQL/RLS/lock execution. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Tx } from "@seats/db";
import { authorizeCurrentPurpose, recheckCurrentPurpose, CurrentAuthorityUnavailableError, type LegacyMemberPurpose } from "../src/current-purpose.ts";
import { MEMBER_SESSION_START_SQL, MEMBER_SESSION_FACTOR_SQL } from "../src/member-session-factor.ts";
import { prepareAccountEntry, accountEntryResponse } from "../src/account-entry.ts";
import { joinFromApprovedRequest } from "../src/join.ts";
import {grantOccurrenceAudience,revokeOccurrenceAudience} from "../src/occurrence-audience.ts";
import { decideJoinRequest } from "@seats/people";
const USER="10000000-0000-4000-8000-000000000010", SESSION="10000000-0000-4000-8000-000000000011";
const PERSON="10000000-0000-4000-8000-000000000012", WARD="10000000-0000-4000-8000-000000000001";
const OCC="10000000-0000-4000-8000-000000000002", OTHER="10000000-0000-4000-8000-000000000003";
const identity={userId:USER,sessionId:SESSION}; const clock={now:()=>new Date("2026-10-17T12:00:00Z")};
function h(){
 const state={live:true,linked:true,member:true,leader:false,revision:"1",version:3,occurrence:true,factorLive:true,sharedWithoutSelection:false,factorStorageFailure:false,sql:[] as string[]};
 const tx:Tx={async query<T extends Record<string,unknown>>(sql:string,params:readonly unknown[]=[]):Promise<T[]>{
  state.sql.push(sql);let rows:unknown[]=[];
  if(sql.includes("seats_lock_current_authority"))rows=[{locked:state.live}];
  else if(sql.includes("FROM identity_session")){assert.match(sql,/expires_at > clock_timestamp\(\)/);assert.doesNotMatch(sql,/FOR SHARE|FOR UPDATE/);rows=state.live?[{id:SESSION,user_id:USER,expires_at:"2026-10-19T12:00:00Z"}]:[];}
  else if(sql.includes("seats_authorize")){rows=state.linked&&state.member&&params[1]===WARD?[{person_id:PERSON,tenant_id:WARD,capabilities:state.leader?["member","super-leader"]:["member"]}]:[];}
  else if(sql.includes("seats_set_context")){assert.deepEqual(params.slice(0,2),[WARD,PERSON]);}
  else if(sql.includes("FROM membership m")){assert.doesNotMatch(sql,/FOR SHARE|FOR UPDATE/);rows=state.member?[{capabilities:state.leader?["member","super-leader"]:["member"],version:state.version,membership_revision:state.revision}]:[];}
  else if(sql===MEMBER_SESSION_START_SQL)rows=[{observed_at:"2026-10-18T03:00:00.000001Z"}];
  else if(sql===MEMBER_SESSION_FACTOR_SQL){
   assert.deepEqual(params,[SESSION,USER,WARD]);
   if(state.factorStorageFailure)throw Object.assign(Error("missing fixed canonical classification source"),{code:"42883"});
   rows=state.factorLive?[{session_id:SESSION,user_id:USER,tenant_id:WARD,principal_id:PERSON,
    session_kind:state.sharedWithoutSelection?"companionship":"individual",companionship_id:null,factor_generation:null,
    verification_id:null,acting_occupant_id:null,credential_version:null,authority_revision:"a".repeat(64),
    observed_at:"2026-10-18T03:00:00.000001Z",valid_until:"2026-10-19T12:00:00Z",
    source_ref:"assisted24:member-session:individual:"+PERSON,checked_at:"2026-10-18T03:00:00.000001Z",
    actor_role:"seats_app",login_role:"seats_app",isolation:"read committed"}]:[];
  }
  else if(sql.includes("FROM occurrence")){rows=state.occurrence&&params[0]===OCC?[{occurrence_id:OCC}]:[];}
  else throw Error("unexpected SQL");return rows as T[];
 }};
 return{state,tx,read:(purpose:LegacyMemberPurpose="request-own")=>authorizeCurrentPurpose(tx,identity,{tenantId:WARD,purpose,occurrenceId:OCC})};
}
test("member grants own purposes; cannot turn member/site-admin/narrow seat into leader/worker",async()=>{
 const f=h();for(const p of ["request-own","household-request","offer-own"] as const)assert.equal((await f.read(p)).ok,true);
 for(const p of ["join-approval","leader-board","publish-plan","create-event","revise-event","cancel-event"] as const)assert.equal((await f.read(p)).ok,false);
 assert.equal((await f.read("messaging.dispatch" as LegacyMemberPurpose)).ok,false);
 f.state.leader=true;for(const p of ["join-approval","leader-board","publish-plan","create-event","revise-event","cancel-event"] as const)assert.equal((await f.read(p)).ok,true);
});
test("current superleader purpose is transaction/operation/ward/occurrence bound and nonserializable",async()=>{
 const f=h();f.state.leader=true;const r=await f.read("publish-plan");assert.ok(r.ok);
 const s={tenantId:WARD,purpose:"publish-plan" as const,occurrenceId:OCC};
 assert.equal(await recheckCurrentPurpose(f.tx,r.grant,s),true);
 assert.equal(await recheckCurrentPurpose(h().tx,r.grant,s),false);
 for(const change of [{purpose:"leader-board" as const},{tenantId:OTHER},{occurrenceId:OTHER}])assert.equal(await recheckCurrentPurpose(f.tx,r.grant,{...s,...change}),false);
 assert.equal(await recheckCurrentPurpose(f.tx,{...r.grant},s),false);
 assert.equal(r.grant.principalId,PERSON);assert.equal(r.grant.tenantVersion,"3");
});
test("stored session loss/link revoke/member removal and unknown ward or occurrence deny neutrally",async()=>{
 const f=h();assert.equal((await f.read()).ok,true);
 for(const key of ["live","linked","member","occurrence"] as const){f.state[key]=false;assert.deepEqual(await f.read(),{ok:false,family:"forbidden",message:"That is not available."});f.state[key]=true;}
 assert.equal((await authorizeCurrentPurpose(f.tx,identity,{tenantId:OTHER,purpose:"request-own"})).ok,false);
 assert.equal((await authorizeCurrentPurpose(f.tx,{...identity,sessionId:"bad"},{tenantId:WARD,purpose:"request-own"})).ok,false);
});
test("role removal and delete-reinsert epoch invalidate original grant after positive control",async()=>{
 const f=h();f.state.leader=true;const r=await f.read("publish-plan");assert.ok(r.ok);const s={tenantId:WARD,purpose:"publish-plan" as const,occurrenceId:OCC};
 f.state.leader=false;assert.equal(await recheckCurrentPurpose(f.tx,r.grant,s),false);
 f.state.leader=true;f.state.revision="2";assert.equal(await recheckCurrentPurpose(f.tx,r.grant,s),false);
 f.state.live=false;assert.equal(await recheckCurrentPurpose(f.tx,r.grant,s),false);
});
test("explicit signup can create auth identity; unknown signin never sends/creates; public shape neutral",async()=>{
 for(const known of [false,true])for(const flow of ["signup","signin"] as const){
  const tx:Tx={async query<T extends Record<string,unknown>>(sql:string,params?:readonly unknown[]){assert.match(sql,/phone_number_verified = true/);assert.deepEqual(params,["+15555550101"]);return (known?[{id:USER}]:[]) as unknown as T[];}};
  const r=await prepareAccountEntry(tx,{flow,phone:"+15555550101"});assert.ok(r);
  assert.equal(r.requestOtp,flow==="signup"||known);assert.equal(r.allowAccountCreation,flow==="signup"&&!known);
  assert.deepEqual(Object.keys(accountEntryResponse(r)).sort(),["challengeId","status"]);
  assert.doesNotMatch(JSON.stringify(accountEntryResponse(r)),/1555555|10000000|existing|creation/);
 }
});
test("invalid flow/contact rejected before identity lookup",async()=>{
 const tx:Tx={query:async()=>{throw Error("must not query");}};
 assert.equal(await prepareAccountEntry(tx,{flow:"signin",phone:"not-phone"}),null);
 assert.equal(await prepareAccountEntry(tx,{flow:"worker" as "signin",phone:"+15555550101"}),null);
});
test("duplicate leader approval updates a waiting request only once; no second consent/member effect",async()=>{
 let waiting=true,writes=0;
 const tx:Tx={async query<T extends Record<string,unknown>>(sql:string){assert.match(sql,/state = 'waiting'/);assert.match(sql,/UPDATE join_request/);if(waiting){waiting=false;writes++;return [{request_id:OCC}] as unknown as T[];}return[];}};
 const actor={tenantId:WARD,actorId:PERSON,capabilities:["member","super-leader"]};
 assert.equal((await decideJoinRequest(tx,actor,clock,OCC,true)).ok,true);
 assert.equal((await decideJoinRequest(tx,actor,clock,OCC,true)).ok,false);
 assert.equal(writes,1);
});
test("join accepted while waiting on lock cannot repeat person/contact/member writes",async()=>{
 // what_bug_this_catches: status helper read approved before another transaction accepted.
 let queries=0;
 const tx:Tx={async query<T extends Record<string,unknown>>(sql:string):Promise<T[]>{queries++;let rows:unknown[]=[];
  if(sql.includes("seats_people_join_status"))rows=[{tenant_id:WARD,request_id:OCC,state:"approved"}];
  else if(sql.includes("set_config"))rows=[];
  else if(sql.includes("FROM join_request")){assert.match(sql,/state FROM join_request/);assert.match(sql,/FOR UPDATE/);rows=[{state:"accepted",person_id:PERSON}];}
  else throw Error("repeated effects must not run");return rows as T[];
 }};
 const r=await joinFromApprovedRequest(tx,{authUserId:USER},clock,{statusToken:"synthetic-status",roles:{rider:true,driver:false}});
 assert.equal(r.ok,false);assert.equal(queries,3);
});
test("uninstalled lock helper forces outer rollback; cannot keep using aborted SQL transaction",async()=>{
 const tx:Tx={query:async()=>{throw Error("42883 missing function");}};
 await assert.rejects(authorizeCurrentPurpose(tx,identity,{tenantId:WARD,purpose:"request-own"}),CurrentAuthorityUnavailableError);
});
test("new-event audience grants exact approved selected accounts; partial inserts rollback completely",async()=>{
 const f=h();f.state.leader=true;let partial=false;const statements:string[]=[];
 const tx:Tx={async query<T extends Record<string,unknown>>(sql:string,params?:readonly unknown[]):Promise<T[]>{
  statements.push(sql);
  if(sql.includes("INSERT INTO occurrence_member_grant")){
   assert.match(sql,/JOIN people_profile/);assert.match(sql,/p.account_state='claimed'/);assert.match(sql,/'member'=ANY\(m.capabilities\)/);
   return(partial?[{person_id:PERSON}]:[{person_id:PERSON},{person_id:OTHER}]) as unknown as T[];
  }
  if(sql.includes("SAVEPOINT seats_occurrence_audience"))return[];
  return f.tx.query<T>(sql,params);
 }};
 const selected={tenantId:WARD,occurrenceId:OCC,personIds:[PERSON,OTHER]};
 assert.equal(await grantOccurrenceAudience(tx,identity,selected),true);
 partial=true;assert.equal(await grantOccurrenceAudience(tx,identity,selected),false);
 assert.ok(statements.includes("ROLLBACK TO SAVEPOINT seats_occurrence_audience"));
 f.state.leader=false;const before=statements.length;assert.equal(await grantOccurrenceAudience(tx,identity,selected),false);
 assert.ok(statements.slice(before).every(sql=>!sql.includes("INSERT INTO occurrence_member_grant")));
});
test("audience revocation is current leader/occurrence-scoped and preserves already-revoked rows",async()=>{
 const f=h();f.state.leader=true;
 const tx:Tx={async query<T extends Record<string,unknown>>(sql:string,params?:readonly unknown[]):Promise<T[]>{
  if(sql.includes("UPDATE occurrence_member_grant")){assert.match(sql,/revoked_at IS NULL/);assert.match(sql,/person_id=ANY\(\$4::uuid\[\]\)/);assert.equal(params?.[0],WARD);assert.equal(params?.[1],OCC);return[{person_id:PERSON}] as unknown as T[];}
  return f.tx.query<T>(sql,params);
 }};
 assert.equal(await revokeOccurrenceAudience(tx,identity,{tenantId:WARD,occurrenceId:OCC,personIds:[PERSON]}),1);
 f.state.leader=false;assert.equal(await revokeOccurrenceAudience(tx,identity,{tenantId:WARD,occurrenceId:OCC,personIds:[PERSON]}),null);
});

test("readiness does not treat missing classification or unselected shared phone as an individual member",async()=>{
 // what_bug_this_catches: updating a scripted fixture with unconditional source DATA could hide missing-source/shared-human authority denial.
 for(const fault of ["factorLive","sharedWithoutSelection"] as const){const f=h();assert.equal((await f.read()).ok,true);
  if(fault==="factorLive")f.state.factorLive=false;else f.state.sharedWithoutSelection=true;
  assert.equal((await f.read()).ok,false);assert.ok(f.state.sql.includes(MEMBER_SESSION_FACTOR_SQL));}
});
test("readiness fixed classification storage failure requires rollback instead of fallback",async()=>{
 const f=h();assert.equal((await f.read()).ok,true);f.state.factorStorageFailure=true;
 await assert.rejects(f.read(),CurrentAuthorityUnavailableError);
});
test("event audience cannot write from membership and leader flags when current classification is absent",async()=>{
 const f=h();f.state.leader=true;f.state.factorLive=false;
 assert.equal(await grantOccurrenceAudience(f.tx,identity,{tenantId:WARD,occurrenceId:OCC,personIds:[PERSON]}),false);
 assert.ok(f.state.sql.includes(MEMBER_SESSION_FACTOR_SQL));assert.ok(f.state.sql.every(sql=>!sql.includes("INSERT INTO occurrence_member_grant")));
});
