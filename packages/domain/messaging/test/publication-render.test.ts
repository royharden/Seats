/** Construction rendering checks, not provider/sink delivery evidence. */
import test from "node:test";
import assert from "node:assert/strict";
import { segmentCount, type Locale } from "@seats/i18n";
import { renderPublicationMessage } from "../src/publication-render.ts";
import type { Tx } from "@seats/db";
import type { Pool } from "pg";
import { decideIntent, dispatchDue } from "../src/outbound.ts";
import { enqueuePublicationNotice, type CanonicalPublicationOrigin } from "../src/publication-notice.ts";
import type { RecipientSource } from "../src/support.ts";

const publicBaseUrl = "https://synthetic.seats.example";
const driver = { firstNames: JSON.stringify(["Ana", "Lee"]), stops: JSON.stringify([
  { label: "Ana", time: "09:10" }, { label: "Lee", time: "09:20" }]), signInUrl: `${publicBaseUrl}/app`, leg: "outbound" };
const rider = { driverFirstName: "Sam", vehicle: "Blue Ford F-150", readyWindow: "09:10–09:20", leg: "outbound" };
for (const locale of ["en", "es", "pt-BR"] as Locale[]) {
  test(`driver ${locale} renders ordered actual stops and one sign-in path`, () => {
    const rendered = renderPublicationMessage("driver-assignment.v1", locale, driver, publicBaseUrl); assert.ok(rendered);
    assert.match(rendered.text, /Ana 09:10, Lee 09:20/); assert.equal(rendered.text.split("/app").length, 2);
    assert.equal(rendered.segmentCount, segmentCount(rendered.text)); assert.equal(rendered.version, 1);
  });
  test(`rider ${locale} keeps outbound and return display facts independent`, () => {
    const outbound = renderPublicationMessage("rider-assignment.v1", locale, rider);
    const back = renderPublicationMessage("rider-assignment.v1", locale, { ...rider,
      driverFirstName: "Ana", vehicle: "Red Toyota", readyWindow: "14:10–14:20", leg: "return" });
    assert.ok(outbound); assert.ok(back); assert.match(outbound.text, /Sam, Blue Ford F-150/);
    assert.match(back.text, /Ana, Red Toyota/); assert.match(outbound.text, /outbound/); assert.match(back.text, /return/);
    assert.doesNotMatch(outbound.text, /14:10|Red Toyota|return/); assert.doesNotMatch(back.text, /09:10|Blue Ford|outbound/);
  });
}

test("R2: a first name with a digit renders for rider, stop label and driver; a number in a name does not", () => {
  // what_bug_this_catches: a member named "Ann 2" silently blocked that Sunday's publish.
  const withDigit = { ...driver, firstNames: JSON.stringify(["Ann 2", "Lee"]), stops: JSON.stringify([
    { label: "Ann 2", time: "09:10" }, { label: "Lee", time: "09:20" }]) };
  assert.match(renderPublicationMessage("driver-assignment.v1", "en", withDigit, publicBaseUrl)!.text, /Ann 2 09:10/);
  assert.match(renderPublicationMessage("rider-assignment.v1", "en", { ...rider, driverFirstName: "Ann 2" })!.text, /Ann 2, Blue Ford/);
  for (const bad of ["Ann 5551234567", "Ann 555 123 4567", "Ann\n2", "2 Ann", "Ann example.com"]) {
    assert.equal(renderPublicationMessage("rider-assignment.v1", "en", { ...rider, driverFirstName: bad }), null, bad);
    assert.equal(renderPublicationMessage("driver-assignment.v1", "en", { ...driver, firstNames: JSON.stringify([bad]),
      stops: JSON.stringify([{ label: bad, time: "09:10" }]) }, publicBaseUrl), null, bad);
  }
});

test("unsafe or incomplete assignment params fail closed, without generic wording", () => {
  assert.equal(renderPublicationMessage("driver-assignment.v1", "en", driver), null);
  for (const base of ["https://elsewhere.invalid", `${publicBaseUrl}/private`, `${publicBaseUrl}?person=private`, "file:///private"])
    assert.equal(renderPublicationMessage("driver-assignment.v1", "en", driver, base), null);
  // what_bug_this_catches: generic assignment text ignores missing/private display facts.
  for (const params of [
    { ...driver, address: "123 Private Road" }, { ...driver, phone: "+15555550101" },
    { ...driver, entryCode: "2222" }, { ...driver, signInUrl: "https://elsewhere.invalid/app" },
    { ...driver, signInUrl: "/app?person=private" }, { ...driver, leg: "both" },
    { ...driver, stops: "not-json" }, { ...driver, stops: "[]" },
    { ...driver, stops: JSON.stringify([{ label: "123 Private Road", time: "09:10" }]) },
    { ...driver, stops: JSON.stringify([{ label: "Ana", time: "09:10", address: "private" }]) },
    { ...driver, stops: JSON.stringify([{ label: "Ana", time: "tomorrow" }]) },
    { ...driver, firstNames: JSON.stringify(["Ana", "Someone Else"]) },
  ]) assert.equal(renderPublicationMessage("driver-assignment.v1", "en", params, publicBaseUrl), null);
  for (const params of [
    { ...rider, phone: "+15555550101" }, { ...rider, vehicle: "" }, { ...rider, vehicle: "+15555550101" },
    { ...rider, readyWindow: "unknown" }, { ...rider, readyWindow: "09:10" },
    { ...rider, driverFirstName: "Sam https://private.invalid" }, { ...rider, leg: "both" },
  ]) assert.equal(renderPublicationMessage("rider-assignment.v1", "en", params, publicBaseUrl), null);
});

function dispatchFixture(intentOverride: Record<string, unknown> = {}) {
  const state={commits:0,failClaimCommit:false,submits:0,current:true,reads:0,loseOnRead:0,rowSource:"stored-source",recipientReads:0,stopAll:false,suppressed:false,consent:true};
  const auth={tenantId:"synthetic-tenant",actorId:"synthetic-worker",capabilities:["messaging_worker"]};
  const pins={occurrence:1,plan:2,contact:3,consent:4,recipientAuthority:5};
  const origin:CanonicalPublicationOrigin={sourceOutboxId:"stored-source",tenantId:auth.tenantId,occurrenceId:"occurrence",
    occurrenceRevision:"1",planId:"plan",planRevision:"2",recipientPersonId:"recipient",contactRevision:"3",
    consentRevision:"4",recipientAuthorityRevision:"5",template:"driver-assignment.v1",templateVersion:"1",
    params:driver,logicalKey:"logical",purpose:"assignment",expiresAt:null,locale:"en",assignmentIds:["assignment"],
    disclosure:{recipientAudience:"driver",aboutPersonIds:["ana","lee"],subjectFirstNames:["Ana","Lee"],driverFirstNames:["Sam"]},
    currentRecipient:{personId:"recipient",phone:"+15555550101",locale:"en",contactRevision:"3",consentRevision:"4",recipientAuthorityRevision:"5"}};
  const queries:string[]=[];
  const tx:Tx={async query<T extends Record<string,unknown>>(sql:string,args:readonly unknown[]=[]):Promise<T[]>{
    queries.push(sql);let rows:unknown[]=[];
    if(sql==="COMMIT") {state.commits++;if(state.failClaimCommit&&state.commits===2)throw Error("lost claim commit");}
    else if(sql==="BEGIN"||sql==="ROLLBACK"||sql.includes("seats_set_context")) { /* simulated protocol */ }
    else if(sql.includes("ORDER BY due_at")){assert.equal(args[2],"stored-source");rows=[{intent_id:"intent"}];}
    else if(sql.includes("FOR UPDATE SKIP LOCKED")){assert.equal(args[3],intentOverride.source_outbox_id===null?null:"stored-source");rows=[{intent_id:"intent",logical_key:"logical",plan_id:"plan",supersede_key:"return-only",
      delivery_class:"first_assignment",recipient_person_id:"recipient",template_id:"driver-assignment.v1",template_version:1,
      purpose:"assignment",params:driver,subject_revision:2,expires_at:null,state:"pending",occurrence_id:"occurrence",
      revision_pins:pins,pinned_locale:"en",source_outbox_id:state.rowSource,...intentOverride}];}
    else if(sql.includes("SELECT timezone"))rows=[{timezone:"America/New_York"}];
    else if(sql.includes("INSERT INTO message_intent"))rows=[{intent_id:"intent"}];
    else if(sql.includes("SET state = 'submitting'"))rows=[{intent_id:"intent"}];
    else if(sql.includes("UPDATE message_intent SET state")||sql.includes("INSERT INTO messaging_exception")) { /* recorded terminal decision */ }
    else if(sql.includes("text_suppression"))rows=state.suppressed?[{suppressed:true}]:[];
    else if(sql.includes("late_notice_hold")||sql.includes("SELECT 1 FROM message_intent")
      ||sql.includes("text_suppression")||sql.includes("INSERT INTO delivery_attempt")) { /* no conflict */ }
    else throw Error(`Unexpected SQL ${sql}`);
    return rows as T[];
  }};
  const pool={connect:async()=>({query:async(sql:string,args?:readonly unknown[])=>({rows:await tx.query(sql,args)}),release(){}})} as unknown as Pool;
  const safety={publicBaseUrl,async stopAll(){return state.stopAll;},contactToken:()=>"synthetic-keyed-contact"};
  const recipients: RecipientSource={async forPerson(){state.recipientReads++;return {personId:"recipient",phone:"+15555550101",locale:"en",
    status:state.consent?"receiving":"consent absent",companionshipRouted:false,contactRevision:3};},async byPhone(){return [];}};
  const revisions={async current(){return {...pins,active:true};}};
  const clock={now:()=>new Date("2026-10-18T12:00:00Z")};
  const publication={sourceOutboxId:"stored-source",origins:{async lockCurrent(actual:Tx,_auth:unknown,source:string){
    assert.equal(source,"stored-source");state.reads++;queries.push("canonical-source-authority");
    return state.current&&state.loseOnRead!==state.reads?origin:null;}}};
  return {state,auth,tx,pool,safety,recipients,revisions,clock,queries,publication,origin};
}

test("actual outbound decision uses rich renderer before recording a send attempt",async()=>{
  const f=dispatchFixture();
  const result=await decideIntent(f.tx,f.auth,"intent",f.clock.now(),f.safety,f.recipients,"holder",f.revisions,f.clock,f.publication);
  assert.ok(result&&result.outcome==="claimed");assert.match(result.body,/Ana 09:10, Lee 09:20/);
  assert.match(result.body,/https:\/\/synthetic.seats.example\/app/);
  assert.equal(f.queries.filter(q=>q.includes("INSERT INTO delivery_attempt")).length,1);
  assert.equal(f.queries[0],"canonical-source-authority");assert.equal(f.state.reads,2);
  assert.equal(f.state.recipientReads,0); // exact canonical source contact, not a directory fallback
});

test("lost outbound claim COMMIT never submits to provider or automatically resends",async()=>{
  const f=dispatchFixture();f.state.failClaimCommit=true;
  await assert.rejects(()=>dispatchDue(f.pool,f.auth,f.clock,{
    async submit(){f.state.submits++;throw Error("must not submit");},async lookup(){return null;},
  },f.safety,f.recipients,f.revisions,{async require(){}},f.publication),/uncertain/);
  assert.equal(f.state.submits,0);assert.equal(f.state.commits,2);
  assert.equal(f.queries.filter(q=>q.includes("INSERT INTO delivery_attempt")).length,1);
});

test("post-enqueue relationship loss with identical recipient epochs denies final claim",async()=>{
  const f=dispatchFixture(); // stored intent pins remain1/2/3/4/5, unchanged
  assert.equal((await enqueuePublicationNotice(f.tx,f.auth,f.origin,f.clock,f.publication.origins,undefined,publicBaseUrl)).created,true);
  f.state.current=false;
  await assert.rejects(()=>decideIntent(f.tx,f.auth,"intent",f.clock.now(),f.safety,f.recipients,"h",f.revisions,f.clock,f.publication),/authority unavailable/);
  assert.equal(f.queries.some(q=>q.includes("FOR UPDATE SKIP LOCKED")),false);
});

for(const problem of ["unrelated source job","lease loss after waits","audience swap","extra shown subject"])
test(`final claim rejects ${problem}`,async()=>{
  const f=dispatchFixture();
  if(problem==="unrelated source job")f.state.rowSource="other-source";
  if(problem==="lease loss after waits")f.state.loseOnRead=2;
  if(problem==="audience swap")f.origin.disclosure={...f.origin.disclosure,recipientAudience:"requester"};
  if(problem==="extra shown subject")f.origin.disclosure={...f.origin.disclosure,aboutPersonIds:["ana"],subjectFirstNames:["Ana"]};
  await assert.rejects(()=>decideIntent(f.tx,f.auth,"intent",f.clock.now(),f.safety,f.recipients,"h",f.revisions,f.clock,f.publication));
  assert.equal(f.queries.some(q=>q.includes("INSERT INTO delivery_attempt")),false);
});

test("a job-bound access port cannot start a tenant-wide due scan without a source scope",async()=>{
 const f=dispatchFixture();await assert.rejects(()=>dispatchDue(f.pool,f.auth,f.clock,{
  async submit(){throw Error("must not submit");},async lookup(){return null;}
 },f.safety,f.recipients,f.revisions,{async require(){}}),/Source-specific/);
 assert.equal(f.queries.length,0);
});


function cancellationFixture(version = 2, params: Record<string,string> = {}) {
  const f = dispatchFixture({template_id:"cancellation",template_version:version,params,purpose:"cancellation",delivery_class:"cancellation"});
  Object.assign(f.origin,{template:"cancellation",templateVersion:String(version),params,purpose:"cancellation"});
  return f;
}
test("actual outbound selects stored v1 event version and preserves dated meeting wording",async()=>{
  // what_bug_this_catches: selecting current publication v2 suppresses/reinterprets a queued event v1.
  const f=dispatchFixture({source_outbox_id:null,template_id:"cancellation",template_version:1,
    params:{sunday:"2026-10-18"},purpose:"event.cancelled",delivery_class:"cancellation"});
  const result=await decideIntent(f.tx,f.auth,"intent",f.clock.now(),f.safety,f.recipients,"h",f.revisions,f.clock);
  assert.ok(result?.outcome==="claimed");assert.equal(result.body,"Seats: the 2026-10-18 meeting is cancelled. This replaces any earlier text.");
});
test("actual outbound publication v2 renders closed neutral correction even in quiet hours",async()=>{
  // what_bug_this_catches: failing to forward queued version or changing urgent cancellation into a routine hold.
  const f=cancellationFixture();const clock={now:()=>new Date("2026-10-18T02:00:00Z")};
  const result=await decideIntent(f.tx,f.auth,"intent",clock.now(),f.safety,f.recipients,"h",f.revisions,clock,f.publication);
  assert.ok(result?.outcome==="claimed");assert.equal(result.body,"Seats: an earlier ride arrangement no longer applies. Check your current ride details with your community leaders.");
  assert.equal(f.queries.filter(q=>q.includes("INSERT INTO delivery_attempt")).length,1);
  assert.equal(f.state.recipientReads,0);assert.deepEqual(f.origin.params,{});assert.equal(f.origin.expiresAt,null);
});
for(const version of [1,3])test(`queued publication cancellation v${version} is denied without reinterpretation or provider call`,async()=>{
  // what_bug_this_catches: old closed-{} v1 is silently upgraded to a new correction meaning.
  const f=cancellationFixture(version);const before=JSON.stringify(f.origin);
  await assert.rejects(()=>dispatchDue(f.pool,f.auth,f.clock,{
    async submit(){f.state.submits++;throw Error("must not submit");},async lookup(){return null;},
  },f.safety,f.recipients,f.revisions,{async require(){}},f.publication),/binding unavailable/);
  assert.equal(f.state.submits,0);assert.equal(JSON.stringify(f.origin),before);
  assert.equal(f.queries.some(q=>q.includes("INSERT INTO delivery_attempt")),false);
  assert.equal(f.queries.some(q=>q.includes("UPDATE message_intent")),false);
});
for(const reason of ["stop all","opt out"])test(`publication v2 still honors ${reason}`,async()=>{
  const f=cancellationFixture();f.state.stopAll=reason==="stop all";f.state.suppressed=reason==="opt out";
  const result=await decideIntent(f.tx,f.auth,"intent",f.clock.now(),f.safety,f.recipients,"h",f.revisions,f.clock,f.publication);
  assert.equal(result?.outcome,reason==="stop all"?"suppressed_stop_all":"suppressed_opt_out");
  assert.equal(f.queries.some(q=>q.includes("INSERT INTO delivery_attempt")),false);
});
for (const malformed of [[], true, 7, null]) test(`actual outbound rejects malformed original params ${JSON.stringify(malformed)} before attempts`, async()=>{
  // what_bug_this_catches: both source and intent carry malformed values but entries/spread treat them as the same empty {}.
  const f = cancellationFixture(2, malformed as unknown as Record<string, string>);
  await assert.rejects(() => decideIntent(f.tx, f.auth, "intent", f.clock.now(), f.safety, f.recipients, "h", f.revisions, f.clock, f.publication), /binding unavailable/);
  assert.equal(f.queries.some(q => q.includes("INSERT INTO delivery_attempt")), false);
  assert.equal(f.queries.some(q => q.includes("UPDATE message_intent")), false);
});
for (const invalid of ["__proto__", "toString", "constructor", ["en"]]) test(`actual generic v1 outbound holds invalid locale ${JSON.stringify(invalid)}`, async()=>{
  // what_bug_this_catches: inherited catalogue locale lookup throws or claims prototype-generated text instead of holding language.
  const f = dispatchFixture({ source_outbox_id: null, template_id: "cancellation", template_version: 1,
    params: { sunday: "2026-10-18" }, purpose: "event.cancelled", delivery_class: "cancellation", pinned_locale: invalid });
  f.recipients.forPerson = async () => ({ personId: "recipient", phone: "+15555550101", locale: invalid as unknown as Locale,
    status: "receiving", companionshipRouted: false, contactRevision: 3 });
  const result = await decideIntent(f.tx, f.auth, "intent", f.clock.now(), f.safety, f.recipients, "h", f.revisions, f.clock);
  assert.equal(result?.outcome, "suppressed_language");
  assert.equal(f.queries.some(q => q.includes("INSERT INTO delivery_attempt")), false);
});
