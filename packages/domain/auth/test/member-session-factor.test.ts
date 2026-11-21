/** Actual private current-purpose implementation; fixed PostgreSQL transport is
 * scripted. This is not actual source24/LOGIN/RLS or original HTTP-token proof. */
import assert from "node:assert/strict";
import test from "node:test";
import type { Tx } from "@seats/db";
import { authorizeCurrentPurpose, recheckCurrentPurpose, CurrentAuthorityUnavailableError, type LegacyMemberPurpose } from "../src/current-purpose.ts";
const id=(n:number)=>`b0000000-0000-4000-8000-${String(n).padStart(12,"0")}`;
const tenant=id(1),person=id(2),user=id(3),session=id(4),comp=id(5),human=id(6),verification=id(7);
function fixture(){
 const state={shared:false,factor:true,source:true,live:true,throws:false,duplicate:false,tick:0,
  override:{} as Record<string,unknown>};
 const stamp=()=>`2026-10-18T03:00:00.${String(++state.tick).padStart(6,"0")}Z`;
 const log:string[]=[];
 const tx:Tx={async query<T extends Record<string,unknown>>(sql:string,params:readonly unknown[]=[]):Promise<T[]>{
  log.push(sql);let rows:Record<string,unknown>[];
  if(sql.includes("seats_lock_current_authority"))rows=[{locked:true}];
  else if(sql.includes("FROM identity_session"))rows=state.live?[{id:session,user_id:user,expires_at:"2026-10-19T00:00:00Z"}]:[];
  else if(sql.includes("seats_authorize"))rows=[{person_id:person,tenant_id:tenant,capabilities:["member"]}];
  else if(sql.includes("seats_set_context"))rows=[];
  else if(sql.includes("membership_revision"))rows=[{capabilities:["member"],version:7,membership_revision:"3"}];
  else if(sql.includes("member-session:source-start")||sql.includes("scoped-purpose:source-start"))rows=[{observed_at:stamp()}];
  else if(sql.includes("seats_read_member_session_factor")){
   if(state.throws)throw Error("actual fixed24 function missing");
   const shared=state.shared;
   const row={session_id:session,user_id:user,tenant_id:tenant,principal_id:person,session_kind:shared?"companionship":"individual",
    companionship_id:shared?comp:null,factor_generation:shared?"2":null,verification_id:shared?verification:null,
    acting_occupant_id:shared?human:null,credential_version:shared?"c".repeat(64):null,authority_revision:"a".repeat(64),
    observed_at:stamp(),valid_until:"2026-10-18T04:00:00Z",source_ref:shared?"assisted24:member-session:companionship:"+comp:"assisted24:member-session:individual:"+person,
    checked_at:stamp(),actor_role:"seats_app",login_role:"seats_app",isolation:"read committed",...state.override};
   rows=state.source&&(!shared||state.factor)?[row]:[];if(state.duplicate&&rows.length)rows.push({...row});
  }else if(sql.includes("seats_read_assisted_purpose_authority")){
   const scope=JSON.parse(params[4] as string);
   rows=[{session_id:session,user_id:user,tenant_id:tenant,principal_id:person,purpose:scope.purpose,scope,
    source_ref:"assisted24:authentication:"+comp,source_revision:"actual-source-1",authority_epoch:"current-source-1",
    authority_kind:"companionship-authentication",acting_occupant_id:null,second_factor_generation:null,
    observed_at:stamp(),checked_at:stamp(),valid_until:"2026-10-18T04:00:00Z"}];
  }else throw Error("Unexpected scripted SQL: "+sql);
  return rows as T[];
 }};
 const identity={userId:user,sessionId:session};
 const scope=(purpose:LegacyMemberPurpose="request-own")=>({tenantId:tenant,purpose});
 return {tx,state,identity,scope,log};
}
test("real individual-source witness retains individual private member purpose",async()=>{
 const h=fixture(),a=await authorizeCurrentPurpose(h.tx,h.identity,h.scope());assert.ok(a.ok);
 assert.equal(await recheckCurrentPurpose(h.tx,a.grant,h.scope()),true);
 assert.ok(h.log.some(sql=>sql.includes("seats_read_member_session_factor")));
});
for(const purpose of ["request-own","household-request","calendar-read","profile-own","household-manage","consent-own","offer-own","history-own","block-own"] as const)
 test(`shared phone OTP without selected factor cannot authorize ${purpose}`,async()=>{
  // what_bug_this_catches: valid shared primary session plus membership reaching legacy community data before accepted human factor.
  const h=fixture();h.state.shared=true;h.state.factor=false;
  assert.equal((await authorizeCurrentPurpose(h.tx,h.identity,h.scope(purpose))).ok,false);
 });
test("selected shared factor identity is part of every actual private grant revision",async()=>{
 // what_bug_this_catches: same session/generation re-verification or occupant rotation preserving an old data grant.
 for(const override of [{verification_id:id(8)},{acting_occupant_id:id(9)},{factor_generation:"3"},
  {credential_version:"d".repeat(64)},{authority_revision:"b".repeat(64)}]){
  const h=fixture();h.state.shared=true;const a=await authorizeCurrentPurpose(h.tx,h.identity,h.scope());assert.ok(a.ok);
  h.state.override=override;assert.equal(await recheckCurrentPurpose(h.tx,a.grant,h.scope()),false);
 }
});
test("only actual assisted authentication bootstrap can precede selected human factor",async()=>{
 const h=fixture();h.state.shared=true;h.state.factor=false;
 assert.equal((await authorizeCurrentPurpose(h.tx,h.identity,{tenantId:tenant,purpose:"assisted-authenticate",companionshipIds:[comp]})).ok,true);
 assert.equal(h.log.some(sql=>sql.includes("seats_read_member_session_factor")),false);
});
test("unknown classification or malformed/shared/foreign source cannot become an individual fallback",async()=>{
 for(const override of [{session_kind:"unknown"},{session_kind:"individual",companionship_id:comp},
  {principal_id:id(99)},{user_id:id(99)},{tenant_id:id(99)},{session_id:id(99)},{login_role:"seats_worker"},
  {actor_role:"seats_t8_controls_owner"},{isolation:"repeatable read"},{valid_until:"2026-10-18T03:00:00.000001Z"},
  {authority_revision:"unqualified"},{source_ref:"assisted24:member-session:individual:"+id(99)}]){
  const h=fixture();h.state.override=override;assert.equal((await authorizeCurrentPurpose(h.tx,h.identity,h.scope())).ok,false);
 }
 const h=fixture();h.state.duplicate=true;assert.equal((await authorizeCurrentPurpose(h.tx,h.identity,h.scope())).ok,false);
});
test("missing canonical24 storage requires rollback rather than permitting legacy membership",async()=>{
 const h=fixture();h.state.throws=true;
 await assert.rejects(authorizeCurrentPurpose(h.tx,h.identity,h.scope()),CurrentAuthorityUnavailableError);
 const k=fixture();k.state.source=false;assert.equal((await authorizeCurrentPurpose(k.tx,k.identity,k.scope())).ok,false);
});
test("ended factor and original query/session changes revoke an issued shared grant",async()=>{
 for(const change of ["factor","session","query"]){
  const h=fixture();h.state.shared=true;const a=await authorizeCurrentPurpose(h.tx,h.identity,h.scope());assert.ok(a.ok);
  if(change==="factor")h.state.factor=false;else if(change==="session")h.state.live=false;else h.tx.query=async()=>[];
  assert.equal(await recheckCurrentPurpose(h.tx,a.grant,h.scope()),false);
 }
});
