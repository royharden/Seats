/** Real canonical planner + original-request authority with SQL boundary doubles.
 * Does not establish PostgreSQL permissions, locks, private framework identity,
 * all-writer participation, mounted producers or delivery/runtime acceptance. */
import test from "node:test";
import assert from "node:assert/strict";
import type { FastifyRequest } from "fastify";
import type { RouteDeps } from "../platform/session.ts";
import type { PublicationTx } from "../../../../packages/domain/dispatch/src/publication-sql.ts";
import { PublicationUnavailable } from "../../../../packages/domain/dispatch/src/sunday-publication.ts";
import { CURRENT_DATABASE_CLOCK_SQL } from "./current-database-clock.ts";
import { PUBLICATION_CHANGE_CONTEXT_SQL, type PublicationChangeSelection } from "./publication-change-source.ts";
import { createOriginalRequestCurrentPublicationRecipientSource, CURRENT_PUBLICATION_RECIPIENT_SCOPE_SQL,
  CURRENT_PUBLICATION_RECIPIENT_FACTS_SQL } from "./current-publication-recipient.ts";
import { memberSessionRows } from "../../../../packages/domain/auth/test/member-session-fake.ts";

type Row=Record<string,unknown>;
const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,"0")}`;
function fixture(){
  const key={tenantId:id(1),occurrenceId:id(2)},actor=id(3),user=id(4),session=id(5),recipient=id(10);
  const original={headers:{cookie:"synthetic-original-session"}} as FastifyRequest;
  const selection:PublicationChangeSelection={...key,currentPlanId:id(20),currentPlanRevision:"3",currentOccurrenceRevision:"4",
    currentAssignmentIds:[id(21)],recipientPersonId:recipient,recipientAudience:"requester",direction:"outbound",aboutPersonIds:[recipient]};
  const state={live:true,leader:true,requestAccepted:true,now:"2026-10-18T12:00:00Z",expiry:"2026-10-18T18:00:00Z",
    actorRole:"seats_app",loginRole:"seats_app",isolation:"read committed",contextTenant:key.tenantId,contextActor:actor,
    scopeReads:0,factsReads:0,clockReads:0,phonePresent:true,throwFacts:false,onFacts:()=>{},onScope:()=>{},onPhone:()=>{},onClock:()=>{},
    profile:{personId:recipient,givenName:"Fictional",birthDate:"1990-01-01",accountState:"claimed",messageLanguage:"en",householdNotices:true,revision:"2"},
    facts:{profiles:[] as Row[],guardians:[] as Row[],households:[] as Row[],contacts:[{id:id(30),value:"+15555550123",state:"verified",sign_in:true,created_at:"2026-01-01T00:00:00Z",revision:"6",rank:"1"}],
      consents:[{state:"given",revision:"7"}],members:[{person:recipient,revision:"8",capabilities:["member"]}]},
    scope:[{...key,tenant_id:key.tenantId,occurrence_id:key.occurrenceId,assignment_id:id(21),request_id:id(22),route_id:id(23),
      active:true,direction:"outbound",request_version:"1",person_id:recipient,person_active:true,rider_active:true,intent:"required",leg_state:"assigned",current_request_version:"1",
      plan_id:id(20),driver_person_id:id(24),plan_revision:"3",previous_plan_revision:"2",plan_occurrence_revision:"4",validated_input_version:"5",validated_progress_version:"0",
      occurrence_revision:"4",publication_revision:"3",input_version:"5",progress_version:"0",status:"scheduled",on_date:"2026-10-18"}] as Row[]};
  state.facts.profiles=[state.profile];
  const events:string[]=[];
  const tx:PublicationTx={async query<T extends Row>(sql:string,params:readonly unknown[]=[]){
    events.push(sql);let rows:unknown[];
    if(sql.includes("seats_lock_current_authority")){assert.deepEqual(params,[session,user]);rows=[{locked:state.live}];}
    else if(memberSessionRows(sql,params,{principalId:actor,now:state.now,sessionExpiresAt:state.expiry,live:state.live}))rows=memberSessionRows(sql,params,{principalId:actor,now:state.now,sessionExpiresAt:state.expiry,live:state.live})!;
    else if(sql.startsWith("SELECT expires_at::text FROM identity_session"))rows=state.live?[{expires_at:state.expiry}]:[];
    else if(sql.includes("FROM identity_session"))rows=state.live?[{id:session,user_id:user,expires_at:state.expiry}]:[];
    else if(sql.includes("seats_authorize"))rows=[{person_id:actor,tenant_id:key.tenantId,capabilities:state.leader?["member","super-leader"]:["member"]}];
    else if(sql.includes("FROM membership m JOIN tenant_stream"))rows=[{capabilities:state.leader?["member","super-leader"]:["member"],version:12,membership_revision:"4"}];
    else if(sql.startsWith("SELECT occurrence_id::text FROM occurrence WHERE"))rows=[{occurrence_id:key.occurrenceId}];
    else if(sql.includes("seats_set_context"))rows=[];
    else if(sql===PUBLICATION_CHANGE_CONTEXT_SQL)rows=[{tenant_id:state.contextTenant,actor_id:state.contextActor,isolation:state.isolation,actor_role:state.actorRole,login_role:state.loginRole}];
    else if(sql===CURRENT_PUBLICATION_RECIPIENT_SCOPE_SQL){
      assert.deepEqual(params,[key.tenantId,key.occurrenceId,selection.currentAssignmentIds]);state.scopeReads++;state.onScope();rows=state.scope.map(r=>({...r,database_now:state.now}));
    }else if(sql.startsWith("SELECT value, state FROM contact_point")){
      assert.deepEqual(params,[selection.recipientPersonId]);state.onPhone();rows=state.phonePresent?[{value:"+15555550123",state:"verified"}]:[];
    }else if(sql===CURRENT_PUBLICATION_RECIPIENT_FACTS_SQL){
      assert.equal(params[0],key.tenantId);assert.equal(params[3],selection.recipientPersonId);assert.equal(params[4],"+15555550123");
      state.factsReads++;state.onFacts();if(state.throwFacts)throw Object.assign(Error("synthetic permission failure"),{code:"42501"});
      rows=[{...state.facts,database_now:state.now}];
    }else if(sql===CURRENT_DATABASE_CLOCK_SQL){state.clockReads++;state.onClock();rows=[{current_database_time:state.now}];}
    else throw Error("Unexpected SQL: "+sql);
    return structuredClone(rows) as T[];
  }};
  const auth={async ward(actual:PublicationTx,request:FastifyRequest,tenant:string){assert.equal(actual,tx);assert.equal(request,original);assert.equal(tenant,key.tenantId);
    return state.requestAccepted?{ok:true,actor:{tenantId:tenant,actorId:actor,capabilities:["member","super-leader"]}}:{ok:false};},
    async currentSession(actual:PublicationTx,request:FastifyRequest){assert.equal(actual,tx);assert.equal(request,original);return state.live?{userId:user,sessionId:session}:null;}} as unknown as RouteDeps["auth"];
  const source=createOriginalRequestCurrentPublicationRecipientSource({auth},original,key);
  return {key,actor,recipient,original,selection,state,events,tx,source,run:()=>source.read(tx,selection)};
}

test("real canonical own-recipient plan yields only scoped epochs and actual session observation bound",async()=>{
  const h=fixture(),before=structuredClone(h.selection),r=await h.run();
  assert.deepEqual(r,{...h.key,recipientPersonId:h.recipient,recipientAudience:"requester",direction:"outbound",aboutPersonIds:[h.recipient],
    contactRevision:"6",consentRevision:"7",recipientAuthorityRevision:"8",observedAt:new Date(h.state.now).toISOString(),validUntil:new Date(h.state.expiry).toISOString()});
  assert.equal(h.state.scopeReads,3);assert.equal(h.state.factsReads,2);assert.equal(h.state.clockReads,1);assert.deepEqual(h.selection,before);
  const clockIndex=h.events.indexOf(CURRENT_DATABASE_CLOCK_SQL);assert.ok(h.events.slice(clockIndex+1).some(e=>e.includes("seats_lock_current_authority")));
  assert.equal(h.events.at(-1),PUBLICATION_CHANGE_CONTEXT_SQL);
  assert.doesNotMatch(JSON.stringify(r),/phone|155555|Fictional|cookie|session|maySend|grant|capabilities/);
  assert.equal(h.events.some(e=>/^(INSERT|UPDATE|DELETE|BEGIN|COMMIT)\b/.test(e)),false);
});

test("canonical guardian-off takes precedence over household-on; household-only obeys mute",async()=>{
  for(const mode of ["guardian-on","guardian-off","household-on","household-off"]){
    const h=fixture(),child=id(11);h.selection.aboutPersonIds=[child];h.state.scope[0]!.person_id=child;
    h.state.facts.profiles.push({...h.state.profile,personId:child,birthDate:"2018-01-01",accountState:"record"});
    h.state.facts.households=[{person:child,household:id(40)},{person:h.recipient,household:id(40)}];
    h.state.profile.householdNotices=mode!=="household-off";
    if(mode.startsWith("guardian"))h.state.facts.guardians=[{subject:child,adult:h.recipient,state:"accepted",notices_on:mode==="guardian-on",accepted_once:true}];
    assert.equal((await h.run())!==null,mode==="guardian-on"||mode==="household-on",mode);
  }
});

test("canonical former guardian history excludes adult household notices without creating a new age rule",async()=>{
  const h=fixture(),subject=id(11);h.selection.aboutPersonIds=[subject];h.state.scope[0]!.person_id=subject;
  h.state.facts.profiles.push({...h.state.profile,personId:subject});
  h.state.facts.households=[{person:subject,household:id(40)},{person:h.recipient,household:id(40)}];
  h.state.facts.guardians=[{subject,adult:h.recipient,state:"removed",notices_on:true,accepted_once:true}];
  assert.equal(await h.run(),null);
});

for(const state of ["stopped","disputed"]){test("canonical current "+state+" consent refuses observation",async()=>{
  const h=fixture();h.state.facts.consents[0]!.state=state;assert.equal(await h.run(),null);
});}
for(const missing of ["consent","contact","membership","profile","language","epoch","own-account"]){test("missing "+missing+" is unavailable rather than invented permission",async()=>{
  const h=fixture();
  if(missing==="consent")h.state.facts.consents=[];
  if(missing==="contact")h.state.phonePresent=false;
  if(missing==="membership")h.state.facts.members=[];
  if(missing==="profile")h.state.facts.profiles=[];
  if(missing==="language")Object.assign(h.state.profile,{messageLanguage:null});
  if(missing==="epoch")Object.assign(h.state.facts.contacts[0]!,{revision:null});
  if(missing==="own-account")h.state.profile.accountState="record";
  assert.equal(await h.run(),null);
});}

test("tied canonical phone rank holds even if numbers happen to agree",async()=>{
  for(const value of ["+15555550123","+15555550124"]){const h=fixture();h.state.facts.contacts.push({...h.state.facts.contacts[0]!,id:id(31),value});assert.equal(await h.run(),null);}
});

test("nonselected phone cannot borrow a consent or revision from another contact",async()=>{
  const h=fixture();h.state.facts.contacts[0]!.value="+15555550124";assert.equal(await h.run(),null);
});

for(const field of ["tenant_id","occurrence_id","plan_id","assignment_id","direction","plan_revision","previous_plan_revision","plan_occurrence_revision","publication_revision","occurrence_revision",
  "current_request_version","validated_input_version","validated_progress_version","person_active","rider_active","leg_state"]){test("actual persisted "+field+" mismatch holds",async()=>{
  const h=fixture(),r=h.state.scope[0]!;r[field]=typeof r[field]==="boolean"?false:field.endsWith("_id")?id(99):"99";assert.equal(await h.run(),null);
});}

test("wrong tenant or occurrence selector is refused before protected source reads",async()=>{
  for(const field of ["tenantId","occurrenceId"]as const){const h=fixture();h.selection[field]=id(99);assert.equal(await h.run(),null);assert.equal(h.events.length,0);}
});
test("unrelated or omitted canonical subject cannot borrow the assignment",async()=>{
  const h=fixture();h.selection.aboutPersonIds=[id(99)];assert.equal(await h.run(),null);
  const extra=fixture();extra.state.scope.push({...extra.state.scope[0]!,person_id:id(11)});extra.state.facts.profiles.push({...extra.state.profile,personId:id(11)});
  extra.state.facts.households=[{person:extra.recipient,household:id(40)},{person:id(11),household:id(40)}];
  assert.equal(await extra.run(),null);
});
test("driver audience is derived from the actual route driver and own canonical notice status",async()=>{
  const h=fixture();h.selection.recipientAudience="driver";assert.equal(await h.run(),null);
  const valid=fixture();valid.selection.recipientAudience="driver";valid.state.scope[0]!.driver_person_id=valid.recipient;
  assert.notEqual(await valid.run(),null);
});
test("source remains bound to its first actual held Tx and captured request",async()=>{
  const h=fixture();assert.notEqual(await h.run(),null);const events=h.events.length;
  const alien:PublicationTx={async query(){throw Error("Foreign Tx must never be used");}};
  assert.equal(await h.source.read(alien,h.selection),null);assert.equal(h.events.length,events);
  const rejected=fixture();rejected.state.requestAccepted=false;assert.equal(await rejected.run(),null);assert.equal(rejected.state.scopeReads,0);
});
for(const role of ["actor","login","isolation","contextTenant","contextActor"]){test("wrong current "+role+" refuses before protected SQL",async()=>{
  const h=fixture();if(role==="actor")h.state.actorRole="seats_worker";else if(role==="login")h.state.loginRole="postgres";
  else if(role==="isolation")h.state.isolation="repeatable read";else h.state[role as "contextTenant"|"contextActor"]=id(99);
  await assert.rejects(h.run(),PublicationUnavailable);assert.equal(h.state.scopeReads,0);
});}
for(const hook of ["onScope","onPhone","onFacts","onClock"]as const){test("revocation after awaited "+hook+" requires rollback",async()=>{
  const h=fixture();h.state[hook]=()=>{h.state.live=false;};await assert.rejects(h.run(),PublicationUnavailable);
});}
test("role loss after actual final database clock is reauthorized",async()=>{
  const h=fixture();h.state.onClock=()=>{h.state.leader=false;};await assert.rejects(h.run(),PublicationUnavailable);
});
test("session expiry is an actual observation bound, not a fabricated TTL",async()=>{
  const h=fixture();h.state.expiry=h.state.now;assert.equal(await h.run(),null);
  const change=fixture();change.state.onFacts=()=>{change.state.expiry="2026-10-18T19:00:00Z";};await assert.rejects(change.run(),PublicationUnavailable);
});
test("source facts or epochs changing between the two real collections hold",async()=>{
  for(const field of ["contact","consent","membership","profile","scope"]){const h=fixture();h.state.onFacts=()=>{if(h.state.factsReads!==2)return;
    if(field==="contact")h.state.facts.contacts[0]!.revision="9";if(field==="consent")h.state.facts.consents[0]!.revision="9";
    if(field==="membership")h.state.facts.members[0]!.revision="9";if(field==="profile")h.state.profile.givenName="Changed";
    if(field==="scope")h.state.scope[0]!.route_id=id(88);
  };assert.equal(await h.run(),null,field);}
});
test("SQL error propagates without attempting recovery queries in an aborted transaction",async()=>{
  const h=fixture();h.state.throwFacts=true;await assert.rejects(h.run(),/synthetic permission failure/);
  assert.equal(h.events.at(-1),CURRENT_PUBLICATION_RECIPIENT_FACTS_SQL);assert.equal(h.state.clockReads,0);
});
test("first publication can observe current facts without inventing historical delivery or change class",async()=>{
  const h=fixture();h.selection.currentPlanRevision="1";
  Object.assign(h.state.scope[0]!,{plan_revision:"1",publication_revision:"1",previous_plan_revision:"0"});
  const r=await h.run();assert.notEqual(r,null);assert.doesNotMatch(JSON.stringify(r),/first_assignment|changeClass|delivery|submission/);
});
test("cancelled occurrence has no active-current source through this path",async()=>{
  const h=fixture();h.state.scope[0]!.status="cancelled";assert.equal(await h.run(),null);
});
test("selected recipient without current member capability cannot borrow leader authority",async()=>{
  const h=fixture();h.state.facts.members[0]!.capabilities=[];assert.equal(await h.run(),null);
});
test("duplicate scope person or contact/profile facts cannot collapse into plausible unique observation",async()=>{
  for(const kind of ["scope","profile","household"]){const h=fixture();
    if(kind==="scope")h.state.scope.push({...h.state.scope[0]!});
    if(kind==="profile")h.state.facts.profiles.push({...h.state.profile});
    if(kind==="household")h.state.facts.households=[{person:h.recipient,household:id(41)},{person:h.recipient,household:id(42)}];
    assert.equal(await h.run(),null,kind);
  }
});
