/** Actual classifier + canonical purpose + D56 reader, scripted SQL/source rows.
 * No PostgreSQL permission/row-lock/serialization/current-recipient mount proof. */
import test from "node:test";
import { MEMBER_SESSION_START_SQL, MEMBER_SESSION_FACTOR_SQL } from "../../../../packages/domain/auth/src/member-session-factor.ts";
import assert from "node:assert/strict";
import type { FastifyRequest } from "fastify";
import type { RouteDeps } from "../platform/session.ts";
import type { PublicationTx } from "../../../../packages/domain/dispatch/src/publication-sql.ts";
import { promise, seal } from "../../../../packages/domain/dispatch/test/publication-change.fixture.ts";
import { priorSubmissionFixture } from "./test-support/prior-submission-fixture.ts";
import { createOriginalRequestPublicationChangeClassifier, PRIOR_PUBLICATION_CHANGE_NOTICE_SQL, PERSISTED_PUBLICATION_PROMISES_SQL,
  type CurrentPublicationRecipientObservation, type PublicationChangeSelection } from "./publication-change-source.ts";
import { CURRENT_DATABASE_CLOCK_SQL } from "./current-database-clock.ts";
import { PUBLICATION_CHANGE_CONTEXT_SQL } from "./publication-change-source.ts";
import { PublicationUnavailable } from "../../../../packages/domain/dispatch/src/sunday-publication.ts";
const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,"0")}`;
function fixture(){
 const prior=priorSubmissionFixture(),key=prior.key,actor=id(50),user=id(51),session=id(52);
 const original={headers:{cookie:"fictional-original-producer"}} as FastifyRequest;
 const selection:PublicationChangeSelection={tenantId:key.tenantId,occurrenceId:key.occurrenceId,currentPlanId:id(20),currentPlanRevision:"3",currentOccurrenceRevision:"3",
  currentAssignmentIds:[id(21)],recipientPersonId:key.recipientPersonId,recipientAudience:key.recipientAudience,direction:key.direction,aboutPersonIds:[...key.aboutPersonIds]};
 const old=promise();Object.assign(old,{tenantId:key.tenantId,occurrenceId:key.occurrenceId,planId:key.planId,planRevision:key.planRevision,
  assignmentId:key.assignmentIds[0]!,requestId:id(60),driverId:id(11),vehicleId:id(61),personIds:[...key.aboutPersonIds]});
 old.timing={...old.timing,assignmentId:old.assignmentId,factId:id(62)};old.occupants=[{segment:1,personId:key.aboutPersonIds[0]!,role:"rider"}];seal(old);
 const current=structuredClone(old);current.planId=selection.currentPlanId;current.planRevision=selection.currentPlanRevision;current.assignmentId=id(21);
 current.timing={...current.timing,assignmentId:current.assignmentId,pickupOffsetMinutes:5.5};current.stops=[{...current.stops[0]!,offsetMinutes:5.5},current.stops[1]!];seal(current);
 const noticeRow={tenant_id:key.tenantId,occurrence_id:key.occurrenceId,outbox_id:key.sourceOutboxId,plan_id:key.planId,plan_revision:key.planRevision,
  occurrence_revision:key.occurrenceRevision,recipient_person_id:key.recipientPersonId,recipient_audience:key.recipientAudience,direction:key.direction,
  about_person_ids:[...key.aboutPersonIds],assignment_ids:[...key.assignmentIds]};
 const state={now:"2026-10-18T12:00:00.500Z",live:true,leader:true,noticeCount:1,promiseReads:0,priorReads:0,
  factorSession:session,factorUser:user,factorTenant:key.tenantId,factorPrincipal:actor,factorCurrent:true,
  factorValidUntil:"2026-10-18T18:00:00Z",factorReads:0,
  failPromises:false,onPromises:()=>{},onPrior:()=>{},appRole:"seats_app",recipientMissing:false,metadata:{} as Record<string,unknown>};
 const events:string[]=[];
 const tx:PublicationTx={async query<T extends Record<string,unknown>>(sql:string,params:readonly unknown[]=[]){
  events.push(sql);let rows:unknown[]|undefined;
  if(sql===MEMBER_SESSION_START_SQL){assert.deepEqual(params,[]);rows=[{observed_at:state.now}];}
  else if(sql===MEMBER_SESSION_FACTOR_SQL){
   state.factorReads++;
   // Canonical SQL is exact; a live row belongs only to this session/user/ward/principal.
   // This scripted individual witness is DATA, never a substitute purpose grant.
   const selected=params.length===3&&params[0]===session&&params[1]===user&&params[2]===key.tenantId;
   rows=selected&&state.live&&state.factorCurrent&&state.factorSession===session&&state.factorUser===user
    &&state.factorTenant===key.tenantId&&state.factorPrincipal===actor?[{
     session_id:state.factorSession,user_id:state.factorUser,tenant_id:state.factorTenant,principal_id:state.factorPrincipal,
     session_kind:"individual",companionship_id:null,factor_generation:null,verification_id:null,acting_occupant_id:null,
     credential_version:null,authority_revision:"a".repeat(64),observed_at:state.now,checked_at:state.now,
     valid_until:state.factorValidUntil,source_ref:"assisted24:member-session:individual:"+state.factorPrincipal,
     actor_role:state.appRole,login_role:state.appRole,isolation:"read committed",
    }]:[];
  }
  else if(sql.includes("seats_lock_current_authority")){assert.deepEqual(params,[session,user]);rows=[{locked:state.live}];}
  else if(sql.startsWith("SELECT expires_at::text FROM identity_session"))rows=state.live?[{expires_at:"2026-10-18T18:00:00Z"}]:[];
  else if(sql.includes("FROM identity_session"))rows=state.live?[{id:session,user_id:user,expires_at:"2026-10-18T18:00:00Z"}]:[];
  else if(sql.includes("seats_authorize"))rows=[{person_id:actor,tenant_id:key.tenantId,capabilities:state.leader?["member","super-leader"]:["member"]}];
  else if(sql.includes("FROM membership m JOIN tenant_stream"))rows=[{capabilities:state.leader?["member","super-leader"]:["member"],version:22,membership_revision:"4"}];
  else if(sql.startsWith("SELECT occurrence_id::text FROM occurrence WHERE"))rows=[{occurrence_id:key.occurrenceId}];
  else if(sql.includes("seats_set_context"))rows=[];
  else if(sql===PUBLICATION_CHANGE_CONTEXT_SQL)rows=[{tenant_id:key.tenantId,actor_id:actor,isolation:"read committed",actor_role:state.appRole,login_role:state.appRole}];
  else if(sql===PRIOR_PUBLICATION_CHANGE_NOTICE_SQL){
   assert.deepEqual(params,[key.tenantId,key.occurrenceId,"3",key.recipientPersonId,key.recipientAudience,key.direction,[...key.aboutPersonIds].sort(),"3",selection.currentPlanId]);
   rows=Array.from({length:state.noticeCount},()=>({...noticeRow,database_now:state.now}));
  }else if(sql===PERSISTED_PUBLICATION_PROMISES_SQL){
   state.promiseReads++;state.onPromises();if(state.failPromises)throw Object.assign(Error("scripted promise SQL unavailable"),{code:"42501"});
   assert.deepEqual(params,[key.tenantId,key.occurrenceId,[...key.assignmentIds,...selection.currentAssignmentIds],[key.planId,selection.currentPlanId]]);
   rows=[old,current].map(p=>({promise:structuredClone(p),active:p===current,people_active:p===current,timing_revoked_at:null,
    plan_occurrence_revision:"3",validated_input_version:p===current?"7":"6",validated_progress_version:"0",current_occurrence_revision:"3",current_plan_revision:"3",
    input_version:"7",progress_version:"0",status:"scheduled",context_tenant:key.tenantId,context_actor:actor,isolation:"read committed",actor_role:"seats_app",login_role:"seats_app",database_now:state.now,...state.metadata}));
  }else if(sql===CURRENT_DATABASE_CLOCK_SQL)rows=[{current_database_time:state.now}];
  else if(sql==="SELECT clock_timestamp()::text AS at")rows=[{at:state.now}];
  else{
   if(sql.includes("FROM dispatch_publication_notice")){state.priorReads++;state.onPrior();}
   return prior.tx.query<T>(sql,params);
  }
  return structuredClone(rows) as T[];
 }};
 const auth={async ward(actual:PublicationTx,request:FastifyRequest,tenant:string){assert.equal(actual,tx);assert.equal(request,original);assert.equal(tenant,key.tenantId);
  return{ok:true,actor:{tenantId:tenant,actorId:actor,capabilities:["member","super-leader"]}};},
  async currentSession(actual:PublicationTx,request:FastifyRequest){assert.equal(actual,tx);assert.equal(request,original);return state.live?{userId:user,sessionId:session}:null;}} as unknown as RouteDeps["auth"];
 const recipient:CurrentPublicationRecipientObservation={tenantId:key.tenantId,occurrenceId:key.occurrenceId,recipientPersonId:key.recipientPersonId,
  recipientAudience:key.recipientAudience,direction:key.direction,aboutPersonIds:[...key.aboutPersonIds],contactRevision:"4",consentRevision:"5",recipientAuthorityRevision:"6",
  observedAt:state.now,validUntil:"2026-10-18T13:00:00Z"};
 const read=createOriginalRequestPublicationChangeClassifier({auth},original,{tenantId:key.tenantId,occurrenceId:key.occurrenceId},{
  async read(actual,s){assert.equal(actual,tx);assert.deepEqual(s,selection);return state.recipientMissing?null:{...structuredClone(recipient),observedAt:state.now};}});
 return{prior,key,actor,user,session,selection,old,current,noticeRow,state,events,recipient,tx,run:()=>read(tx,selection)};
}

test("actual stored prior selector, correlated submission and persisted pickup diff produce a source-only class",async()=>{
 const h=fixture(),r=await h.run();assert.equal(r.kind,"classified");
 if(r.kind!=="classified")return;assert.equal(r.changeClass,"changed_pickup");assert.equal(r.priorSubmission.status,"provider_accepted");
 assert.equal(r.priorSubmission.sourceOutboxId,h.key.sourceOutboxId);assert.equal(h.state.promiseReads,3);assert.equal(h.state.priorReads,2);
 assert.equal(h.events.at(-1),CURRENT_DATABASE_CLOCK_SQL);assert.doesNotMatch(JSON.stringify(r),/providerSid|synthetic-submission-sid|phone|notice_params|readyWindow|Blue van/);
 assert.equal(h.events.some(e=>/^(INSERT|UPDATE|DELETE|BEGIN|COMMIT)\b/.test(e)),false);
});

test("classifier holds when stored notice links disagree with actual dispatch-plan revision",async()=>{
 // what_bug_this_catches: a copied link revision bypasses the reader's actual dispatch_plan join.
 for(const actual of ["1","3",undefined]){const h=fixture();h.prior.links[0]!.actual_plan_revision=actual;
  assert.deepEqual(await h.run(),{kind:"unknown",reason:"prior_submission_unknown"});
  assert.equal(h.state.priorReads,1);assert.equal(h.state.promiseReads,1);
 }
});

test("original assignment cannot borrow another linked plan even with matching recipient and assignment IDs",async()=>{
 // what_bug_this_catches: changed-assignment history rules leak into original assignment lineage.
 for(const revision of ["1","2"]){const h=fixture();h.prior.links[0]!.plan_id=id(91);
  h.prior.links[0]!.plan_revision=h.prior.links[0]!.actual_plan_revision=revision;
  assert.deepEqual(await h.run(),{kind:"unknown",reason:"prior_submission_unknown"});
 }
});

test("correlated changed-assignment submissions retain classification with the actual immediate prior plan",async()=>{
 // what_bug_this_catches: reader rebasing silently converts legitimate changed-assignment history to unknown.
 for(const change of ["changed_pickup","other_plan_change"]){const h=fixture();
  h.prior.row.purpose=h.prior.row.payload_purpose=h.prior.row.intent_purpose="changed_assignment";
  h.prior.row.change_class=h.prior.row.delivery_class=change;
  const result=await h.run();assert.equal(result.kind,"classified");
  if(result.kind==="classified")assert.equal(result.changeClass,"changed_pickup");
 }
});

test("rebased prior fixture retains legitimate older inactive changed-assignment links with actual historical lineage",async()=>{
 // what_bug_this_catches: adding actual_plan_revision erases the reader's supported historical changed-assignment case.
 // Reader-level source protocol check; this does not expand the classifier's immediately-prior-plan frame scope.
 const h=priorSubmissionFixture();h.row.purpose=h.row.payload_purpose=h.row.intent_purpose="changed_assignment";
 h.row.change_class=h.row.delivery_class="changed_pickup";
 h.links[0]!.plan_id=id(91);h.links[0]!.plan_revision=h.links[0]!.actual_plan_revision="1";h.links[0]!.active=false;
 assert.equal((await h.run()).kind,"known_submission");
 h.links[0]!.actual_plan_revision="2";assert.deepEqual(await h.run(),{kind:"unknown",reason:"lineage_mismatch"});
});
test("same pickup with an actual driver change is other_plan_change; pure new IDs are unchanged",async()=>{
 for(const changed of [false,true]){const h=fixture();h.current.timing={...h.old.timing,assignmentId:h.current.assignmentId};h.current.stops=structuredClone(h.old.stops);
  if(changed)h.current.driverId=id(80);seal(h.current);const r=await h.run();
  assert.equal(r.kind,changed?"classified":"unchanged");if(r.kind==="classified")assert.equal(r.changeClass,"other_plan_change");
 }
});
test("absent or ambiguous prior notice never becomes an inferred first assignment",async()=>{
 for(const count of [0,2]){const h=fixture();h.state.noticeCount=count;assert.deepEqual(await h.run(),{kind:"unknown",reason:"prior_notice_missing_or_ambiguous"});assert.equal(h.state.priorReads,0);}
});
test("pending, ambiguous, failed or mismatched prior submission remains unknown",async()=>{
 for(const status of ["pending","ambiguous","definite_failure"]){const h=fixture();h.prior.row.intent_state=h.prior.row.attempt_state=status;
  assert.deepEqual(await h.run(),{kind:"unknown",reason:"prior_submission_unknown"});}
 const other=fixture();other.prior.row.payload_subjects=[id(90)];assert.equal((await other.run()).kind,"unknown");
});
test("same person with changed current contact/consent/authority epoch does not prove receipt at new scope",async()=>{
 for(const field of ["contactRevision","consentRevision","recipientAuthorityRevision"]as const){const h=fixture();h.recipient[field]="99";
  assert.deepEqual(await h.run(),{kind:"unknown",reason:"recipient_epoch_unreconciled"});}
});

test("missing canonical current recipient facts hold before attempting historical submission proof",async()=>{
 const h=fixture();h.state.recipientMissing=true;
 assert.deepEqual(await h.run(),{kind:"unknown",reason:"recipient_epoch_unreconciled"});assert.equal(h.state.priorReads,0);
});

test("recipient consent changes during awaited proof cannot reuse an earlier recipient observation",async()=>{
 const h=fixture();h.state.onPrior=()=>{if(h.state.priorReads===2)h.recipient.consentRevision="8";};
 assert.deepEqual(await h.run(),{kind:"unknown",reason:"source_changed"});
});
test("mixed or changed leg/subject data cannot borrow a prior announcement",async()=>{
 const h=fixture();h.current.direction="return";seal(h.current);assert.equal((await h.run()).kind,"unknown");
 const wrong=fixture();wrong.current.personIds=[id(91)];seal(wrong.current);assert.equal((await wrong.run()).kind,"unknown");
});
test("current role loss is not waived by cached ward metadata; mid-read revocation propagates rollback-required refusal",async()=>{
 const h=fixture();h.state.leader=false;assert.deepEqual(await h.run(),{kind:"unknown",reason:"current_authority_unavailable"});assert.equal(h.state.promiseReads,0);
 const revoked=fixture();revoked.state.onPrior=()=>{revoked.state.live=false;};await assert.rejects(revoked.run(),e=>e instanceof PublicationUnavailable);
});
test("worker or privileged role cannot enter protected producer-source reads",async()=>{
 for(const role of ["seats_worker","seats_t6_owner"]){const h=fixture();h.state.appRole=role;
  assert.deepEqual(await h.run(),{kind:"unknown",reason:"current_authority_unavailable"});assert.equal(h.state.promiseReads,0);assert.equal(h.state.priorReads,0);}
});
test("missing version facts do not pass merely because two unknown fields compare equal",async()=>{
 const h=fixture();h.state.metadata={input_version:undefined,validated_input_version:undefined};
 assert.deepEqual(await h.run(),{kind:"unknown",reason:"promise_source_unavailable"});assert.equal(h.state.priorReads,0);
});
test("changed persisted promises after awaited source work hold instead of classifying an earlier frame",async()=>{
 const h=fixture();h.state.onPrior=()=>{if(h.state.priorReads===1){h.current.driverId=id(88);seal(h.current);}};
 assert.deepEqual(await h.run(),{kind:"unknown",reason:"source_changed"});
});
test("final common NOW expires actual recipient evidence without extending or clamping its bound",async()=>{
 const h=fixture();h.state.onPrior=()=>{if(h.state.priorReads===2)h.state.now="2026-10-18T13:00:00Z";};
 assert.deepEqual(await h.run(),{kind:"unknown",reason:"expired_observation"});assert.equal(h.recipient.validUntil,"2026-10-18T13:00:00Z");
});
test("actual source SQL failures escape for outer rollback, never normal absence or default urgency",async()=>{
 for(const source of ["promise","submission"]){const h=fixture();if(source==="promise")h.state.failPromises=true;else h.prior.state.sqlDenied=true;
  await assert.rejects(h.run(),(e:unknown)=>!!e&&typeof e==="object"&&"code"in e&&e.code==="42501");}
});


test("canonical factor fixture requires exact SQL and original session/user/tenant selectors",async()=>{
 // what_bug_this_catches: a permissive scripted factor row authorizes arbitrary lookup selectors.
 const h=fixture(),correct=[h.session,h.user,h.key.tenantId];
 assert.equal((await h.tx.query(MEMBER_SESSION_FACTOR_SQL,correct)).length,1);
 for(const params of [[id(90),h.user,h.key.tenantId],[h.session,id(90),h.key.tenantId],
  [h.session,h.user,id(90)],[h.user,h.session,h.key.tenantId],correct.slice(0,2),[...correct,id(90)]]){
  assert.deepEqual(await h.tx.query(MEMBER_SESSION_FACTOR_SQL,params),[]);
 }
 await assert.rejects(h.tx.query(MEMBER_SESSION_FACTOR_SQL+" /* altered */",correct));
 assert.equal(h.state.promiseReads,0);assert.equal(h.state.priorReads,0);
});

test("canonical factor fixture refuses foreign stored session/user/tenant/principal and stale state before source reads",async()=>{
 // what_bug_this_catches: a foreign or removed factor row masks missing current authority in classifier tests.
 for(const field of ["factorSession","factorUser","factorTenant","factorPrincipal"]as const){
  const h=fixture();h.state[field]=id(90);
  assert.deepEqual(await h.run(),{kind:"unknown",reason:"current_authority_unavailable"});
  assert.equal(h.state.factorReads,1);assert.equal(h.state.promiseReads,0);assert.equal(h.state.priorReads,0);
 }
 for(const field of ["live","factorCurrent"]as const){
  const h=fixture();h.state[field]=false;
  assert.deepEqual(await h.run(),{kind:"unknown",reason:"current_authority_unavailable"});
  assert.equal(h.state.promiseReads,0);assert.equal(h.state.priorReads,0);
 }
});

test("canonical reader rejects expired or session-outliving factor witness without classifier effects",async()=>{
 // what_bug_this_catches: a synthetic success row bypasses the canonical witness validity bounds.
 for(const until of ["2026-10-18T12:00:00.500Z","2026-10-18T11:59:59Z","2026-10-18T18:00:00.001Z"]){
  const h=fixture();h.state.factorValidUntil=until;
  assert.deepEqual(await h.run(),{kind:"unknown",reason:"current_authority_unavailable"});
  assert.equal(h.state.factorReads,1);assert.equal(h.state.promiseReads,0);assert.equal(h.state.priorReads,0);
 }
});
