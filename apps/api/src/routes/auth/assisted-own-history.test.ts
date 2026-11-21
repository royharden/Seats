import assert from "node:assert/strict";
import test from "node:test";
import {registerAssistedOwnHistoryRoute} from "./assisted-own-history.ts";
import {INITIAL_RETENTION} from "../../../../../packages/domain/privacy/retention.ts";
const id=(n:number)=>"b0000000-0000-4000-8000-"+String(n).padStart(12,"0");
const ward=id(1), subject=id(2), account=id(3), foreign=id(4);
for(const scenario of ["claimed","former","wrong ward","foreign rows","revoked attachment","revoked ward","revoked session","missing factor","rotated factor","selected factor","midnight","incomplete","policy changed","watermark advanced","late tombstone","pickup expired","weekly expired","transferred account","missing registry","truncated batch","missing producer","duplicate revision","non-Sunday","complete empty"] as const){
 test("assisted own-history GET: "+scenario,async()=>{
  const identity={sessionId:id(scenario==="former"?8:6),userId:id(scenario==="former"?9:7)};
  let wardReads=0,sessionReads=0,attachments=0,sourceReads=0;
  const shared = ["missing factor","rotated factor","selected factor"].includes(scenario);
  const principal = scenario==="former" ? id(90) : account;
  let factorReads=0,retentionReads=0,tick=0;
  const stamp=()=>`2026-10-18T03:00:00.${String(++tick).padStart(6,"0")}Z`;
  let handle!: (req:unknown,reply:unknown)=>Promise<unknown>;
  const path="/v1/assisted/claims/:subjectId/history";
  const sql:string[]=[];
  const client={async query(q:string,params?:unknown[]){
   sql.push(q);
   const date = "2026-11-01";
   if(q.includes("America/New_York")) return {rows:[{read_date:scenario==="midnight" && sourceReads>0?"2026-11-02":date}]};
   const envelope={tenant_id:ward,subject_id:subject,account_id:principal,read_date:date,source_epoch:id(21),
    policy_version:1,watermark:"12",complete_through:"12"};
   if(q.includes("seats_select_retained_own_history")){
    assert.deepEqual(params,[identity.sessionId,identity.userId,ward,subject,principal,date]);
    retentionReads++;
    const version=scenario==="policy changed" && sourceReads ? 2 : 1;
    const watermark=scenario==="watermark advanced" && sourceReads ? "13":"12";
    return {rows:scenario==="missing registry"?[]:[{...envelope,policy_version:version,policy:{...INITIAL_RETENTION,version},
     watermark,complete_through:scenario==="incomplete"?"11":watermark}]};
   }
   if(q.includes("seats_read_retained_own_leg_revisions")){
    assert.deepEqual(params,[identity.sessionId,identity.userId,ward,subject,principal,date,id(21),1,"12"]);
    sourceReads++;
    if(scenario==="missing producer")throw Object.assign(new Error("undefined function"),{code:"42883"});
    const sunday=scenario==="non-Sunday"?"2026-10-26":scenario==="pickup expired"?"2026-07-05":scenario==="weekly expired"?"2025-09-07":leg.sunday;
    const row={tenantId:scenario==="foreign rows"?foreign:ward,subjectId:subject,legId:leg.id,
     sequence:"5",kind:"displayed",leg:{...leg,sunday}};
    const revisions=scenario==="complete empty"?[]:scenario==="late tombstone"?[{...row,kind:"removed",sequence:"9",leg:null},row]:scenario==="duplicate revision"?[row,row]:[row];
    return {rows:[{...envelope,revision_count:revisions.length+(scenario==="truncated batch"?1:0),revisions}]};
   }
   if(q.includes("seats_lock_current_authority")) return {rows:[{locked:true}]};
   if(q.includes("FROM identity_session")) return {rows:[{id:identity.sessionId,user_id:identity.userId,expires_at:"2026-10-19T00:00:00Z"}]};
   if(q.includes("seats_authorize")) return {rows:[{person_id:principal,tenant_id:ward,capabilities:["member"]}]};
   if(q.includes("membership_revision")) return {rows:[{capabilities:["member"],version:7,membership_revision:"3"}]};
   if(q.includes("member-session:source-start")) return {rows:[{observed_at:stamp()}]};
   if(q.includes("seats_read_member_session_factor")){
    factorReads++;
    assert.deepEqual(params,[identity.sessionId,identity.userId,ward]);
    if(scenario==="missing factor") return {rows:[]};
    return {rows:[{session_id:identity.sessionId,user_id:identity.userId,tenant_id:ward,principal_id:principal,
     session_kind:shared?"companionship":"individual",companionship_id:shared?id(30):null,factor_generation:shared?"2":null,
     verification_id:shared?id(scenario==="rotated factor" && sourceReads>0?35:32):null,
     acting_occupant_id:shared?id(33):null,credential_version:shared?"c".repeat(64):null,authority_revision:"a".repeat(64),
     observed_at:stamp(),valid_until:"2026-10-18T04:00:00Z",source_ref:shared?"assisted24:member-session:companionship:"+id(30):"assisted24:member-session:individual:"+principal,
     checked_at:stamp(),actor_role:"seats_app",login_role:"seats_app",isolation:"read committed"}]};
   }
   if(q.includes("seats_read_own_assisted_history_attachment")){
    attachments++;
    assert.deepEqual(params,[identity.sessionId,identity.userId,ward,subject]);
    const visible=scenario!=="former" && !(scenario==="revoked attachment" && attachments===2);
    return {rows:visible?[{account_id:scenario==="transferred account" && attachments===2?foreign:account,subject_id:subject}]:[]};
   }
   return {rows:[]};
  },release(){sql.push("release")}};
  const leg={tenantId:ward,id:"past",subjectId:subject,householdId:"original",sunday:"2026-10-25",
   direction:"home" as const,lastShownAt:"2026-10-25T15:00:00Z",driverFirstName:"Jo",vehicle:"van",pickupAddress:"10 Oak",
   annotation:"assigned" as const,requestedById:"private-id",requestedByFirstName:"Jo",phone:"private-phone"};
  registerAssistedOwnHistoryRoute({get(p:string,h:typeof handle){assert.equal(p,path);handle=h}} as never,
    {connect:async()=>client} as never);
  const req={params:{subjectId:subject},query:{},headers:{"x-seats-ward":scenario==="wrong ward"?foreign:ward},server:{seatsAuth:{
   async session(original:unknown){assert.equal(original,req);return identity},
   async currentSession(_tx:unknown,original:unknown){assert.equal(original,req);sessionReads++;
    return scenario==="revoked session" && sessionReads===2 ? null : identity;},
   async ward(_tx:unknown,original:unknown,selected:string){assert.equal(original,req);wardReads++;
    return selected!==ward || (scenario==="revoked ward" && wardReads===2) ? {ok:false} :
     {ok:true,actor:{tenantId:ward,actorId:scenario==="former"?id(90):account,capabilities:[]}};}
  }}};
  let code=200,body:unknown,cache:unknown;
  await handle(req,{header(k:string,v:string){assert.equal(k,"Cache-Control");cache=v;return this},
   code(n:number){code=n;return this},send(v:unknown){body=v;assert.deepEqual(sql.slice(-2),[["foreign rows","incomplete","missing registry","missing producer","truncated batch","duplicate revision","non-Sunday"].includes(scenario)?"ROLLBACK":"COMMIT","release"]);return this}});
  assert.equal(cache,"no-store");
  if(scenario==="claimed" || scenario==="selected factor" || scenario==="late tombstone" || scenario==="pickup expired" || scenario==="weekly expired" || scenario==="complete empty"){
   assert.equal(code,200);
   const res=body as {outcome:string; history:{rows:{id:string}[]}};
   assert.equal(res.outcome,"allowed");
   assert.deepEqual(res.history.rows.map(row=>row.id),scenario==="late tombstone" || scenario==="weekly expired" || scenario==="complete empty"?[]:["past"]);
   assert.ok(!JSON.stringify(res).includes("private-"));
   if(scenario==="pickup expired")assert.equal((res.history.rows[0] as {pickupAddress?:unknown}).pickupAddress,null);
  }else{assert.equal(code,403);assert.deepEqual(body,{outcome:"refused"});}
  if(scenario==="missing factor") assert.deepEqual([retentionReads,attachments,sourceReads],[0,0,0]);
  if(scenario==="rotated factor") {assert.equal(sourceReads,1);assert.ok(factorReads>=2);}
  if(scenario==="wrong ward" || scenario==="former" || scenario==="incomplete" || scenario==="missing registry")assert.equal(sourceReads,0);
 });
}
