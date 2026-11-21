// Construction controls use SQL protocol recorders. They do NOT execute PostgreSQL, RLS or locks.
import assert from "node:assert/strict";
import test from "node:test";
import type { Tx } from "@seats/db";
import type { AuthorizedContext } from "@seats/shared";
import { render } from "@seats/i18n";
import { createSyntheticVendor,createContactToken,assertVerifiedInbound,assertVerifiedCallback } from "../../../sms/src/synthetic-vendor.ts";
import { createSqlIngressRepository,type MessagingAccess } from "../src/ingress-repository.ts";
import { claimWorkerLease,requireWorkerLease,tokenHash,type WorkerLease } from "../src/worker-lease.ts";
import { materializeEventReminders,tickEventReminders,type EventSnapshot } from "../src/event-reminders.ts";
import { createSqlDeliverySafety } from "../src/delivery-policy.ts";
import { recoverExpiredSubmitting,supersedeAssignmentNotices } from "../src/outbound.ts";
import { processAssistedNotice } from "../src/assisted-notice.ts";
import { safeRevision } from "../src/current-recipient.ts";
import { createLeasedMessagingAccess } from "../src/lease-access.ts";
import { createLateAcceptedIntakeWriter } from "../src/late-accepted-intake.ts";
import { createLateIngressContext } from "../src/late-ingress-context.ts";

const auth:AuthorizedContext={tenantId:"tenant-a",actorId:"worker-a",capabilities:["messaging_worker"]};
const access:MessagingAccess={async require(){}}; // explicit authorization DOUBLE, not readiness evidence
const synchronize=async(_tx:Tx)=>{}; // explicit canonical-lock DOUBLE; real D29 helper REQUIRED
const fixed=()=>new Date("2026-10-14T15:00:00Z");
const key=new Uint8Array(32).fill(19),contactToken=createContactToken(key);
function recorder(answer:(sql:string,params:readonly unknown[])=>Record<string,unknown>[] = ()=>[]) {
  const calls:{sql:string;params:readonly unknown[]}[]=[];
  const tx:Tx={async query<T extends Record<string,unknown>>(sql:string,params:readonly unknown[]=[]) {
    calls.push({sql,params}); return answer(sql,params) as T[];
  }};
  return {tx,calls};
}
const inbound={eventId:"event-1",receiverKey:"receiver-a",senderPhone:"+15555550122",body:"YES"};
const vendor=createSyntheticVendor(key);
const verified=(body="YES")=>vendor.verify({...inbound,body},vendor.sign({...inbound,body}))!;
const prompt={prompt_id:"p1",revision:"3",kind:"rider_confirmation",occurrence_id:"occ1",context_digest:"digest1",expires_at:"2026-10-14T17:00:00Z",command_intent:"demand.confirm",offer_binding:null};
function ingressFixture(body="YES",suppressed=false) {
  return recorder(sql=>{
    if(sql.includes("clock_timestamp()::text"))return [{at:fixed().toISOString()}];
    if(sql.includes("seats_lock_messaging_receiver"))return [{receiver_id:"receiver-a"}];
    if(sql.includes("FROM contact_point"))return [{person_id:"person-a",contact_id:"contact-a",revision:"4"}];
    if(sql.includes("FROM text_suppression"))return suppressed?[{one:1}]:[];
    if(sql.includes("FROM messaging_prompt"))return [prompt,{...prompt,prompt_id:"p2",kind:"driver_confirmation"}];
    return [];
  });
}
test("external signatures bind receiver/sender/body; a cast/cloned inbound cannot cross verified adapter",()=>{
  assert.ok(verified());
  assert.equal(vendor.verify({...inbound,senderPhone:"+15555550123"},vendor.sign(inbound)),null);
  assert.equal(vendor.verify({...inbound,receiverKey:"receiver-b"},vendor.sign(inbound)),null);
  assert.throws(()=>assertVerifiedInbound({...verified()}),/Verified receiving adapter/);
  assert.notEqual(contactToken("tenant-a",inbound.senderPhone),contactToken("tenant-b",inbound.senderPhone));
});
test("callback signature binds receiving endpoint, SID and status; raw/cloned callback is rejected",()=>{
  const event={eventId:"cb-1",receiverKey:"receiver-a",sid:"vendor-sid",status:"delivered" as const,providerTime:fixed().toISOString()};
  const signed=vendor.verifyCallback(event,vendor.signCallback(event));assert.ok(signed);
  assertVerifiedCallback(signed);
  assert.equal(vendor.verifyCallback({...event,sid:"another-sid"},vendor.signCallback(event)),null);
  assert.equal(vendor.verifyCallback({...event,receiverKey:"receiver-b"},vendor.signCallback(event)),null);
  assert.throws(()=>assertVerifiedCallback({...signed}),/Verified callback/);
});
test("STOP persists suppression before any ride prompt; disputed START update is not unconditional",async()=>{
  const f=ingressFixture("STOP");
  const repo=createSqlIngressRepository(access,contactToken);
  assert.equal((await repo.receive(f.tx,auth,verified("STOP"))).outcome,"suppressed");
  assert.equal(f.calls.some(c=>c.sql.includes("FROM messaging_prompt")),false);
  assert.ok(f.calls.some(c=>c.sql.includes("INSERT INTO text_suppression")));
  const g=ingressFixture("START",true); await repo.receive(g.tx,auth,verified("START"));
  const update=g.calls.find(c=>c.sql.includes("UPDATE text_consent"));
  assert.match(update!.sql,/AND state='stopped'/);
});
test("suppressed YES retains original receipt chronology and never snapshots a later lifted prompt",async()=>{
  const f=ingressFixture("YES",true);
  assert.equal((await createSqlIngressRepository(access,contactToken).receive(f.tx,auth,verified())).outcome,"suppressed");
  assert.equal(f.calls.some(c=>c.sql.includes("FROM messaging_prompt")),false);
  assert.match(f.calls.find(c=>c.sql.includes("FROM text_suppression"))!.sql,/lifted_at > \$3/);
});
test("receipt stores ALL actionable prompts rather than selecting the first YES context",async()=>{
  const f=ingressFixture();
  await createSqlIngressRepository(access,contactToken).receive(f.tx,auth,verified());
  const insert=f.calls.find(c=>c.sql.includes("INSERT INTO messaging_ingress"))!;
  const contexts=JSON.parse(String(insert.params[13]));
  assert.deepEqual(contexts.map((p:{prompt_id:string})=>p.prompt_id),["p1","p2"]);
  assert.equal(insert.params[10],fixed().toISOString());
  assert.equal(f.calls.some(c=>c.sql.includes("command_receipt")),false);
});
test("reused provider event with different sender is rejected even when body matches",async()=>{
  const f=recorder(sql=>sql.includes("clock_timestamp()::text")?[{at:fixed().toISOString()}]
    :sql.includes("seats_lock_messaging_receiver")?[{receiver_id:"receiver-a"}]
    :sql.includes("FROM messaging_ingress")?[{body_digest:tokenHash("YES"),sender_token:contactToken(auth.tenantId,"+15555550123")}]:[]);
  await assert.rejects(()=>createSqlIngressRepository(access,contactToken).receive(f.tx,auth,verified()),/identity conflict/);
});
test("post-command accepted history requires an actual committed receipt/outbox, never a PRE-command placeholder",async()=>{
  const f=recorder(sql=>sql.includes("FROM messaging_ingress")?[{inbound_id:"i",receiver_id:"r",sender_person_id:"p",
    sender_contact_id:"c",contact_revision:"4",body_digest:"digest",received_at:fixed().toISOString(),
    classification:"yes",outcome:"pending",prompt_snapshot:[prompt]}]:[]);
  await assert.rejects(()=>createSqlIngressRepository(access,contactToken).recordAcceptedIntake(f.tx,auth,
    {inboundId:"i",promptId:"p1",commandId:"cmd",outboxId:"out"}),/Actual committed command/);
  assert.equal(f.calls.some(c=>c.sql.includes("INSERT INTO messaging_accepted_intake")),false);
});
test("late accepted lineage requires canonical accepted event even without recipient publication notices",async()=>{
  const p={...prompt,kind:"insertion_offer",offer_binding:{offerId:"own-offer",offerVersion:3,inputVersion:4,progressVersion:5}};
  const original={inbound_id:"i",receiver_id:"r",sender_person_id:"p",sender_contact_id:"c",contact_revision:"4",
    body_digest:tokenHash("YES"),received_at:fixed().toISOString(),classification:"yes",outcome:"pending",prompt_snapshot:[p]};
  let eventPresent=false;
  const f=recorder(sql=>sql.includes("FROM messaging_ingress")?[original]:sql.includes("FROM command_receipt r")&&eventPresent?[{created_at:fixed().toISOString()}]:[]);
  const writer=createLateAcceptedIntakeWriter(access,contactToken);
  const input={actorId:"p",inboundId:"i",promptId:"p1",commandId:"cmd",outboxId:"accepted-event",commandDigest:tokenHash("actual-normalized-command")};
  await assert.rejects(()=>writer(f.tx,auth,input),/Actual committed own late/);
  assert.equal(f.calls.some(c=>c.sql.includes("INSERT INTO messaging_accepted_intake")),false);
  eventPresent=true;await writer(f.tx,auth,input);
  const query=f.calls.find(c=>c.sql.includes("FROM command_receipt r"))!;
  assert.match(query.sql,/b.intent='late.insertion_accepted'/);
  assert.match(query.sql,/b.payload->>'commandDigest'=r.payload_digest/);
  assert.equal(query.sql.includes("dispatch_notice_assignment"),false); // zero consent recipients does not erase acceptance
  const origin=JSON.parse(String(query.params[12]));
  assert.equal(origin.promptRevision,3);assert.equal(origin.replyKind,"YES");
  assert.equal(origin.bodyDigest,original.body_digest);
  assert.ok(f.calls.some(c=>c.sql.includes("NULL,$8::timestamptz,'late'")));
});
test("late context cannot use requested tenant as authority; expired lease fails before tenant context write",async()=>{
  const lease:WorkerLease={tenantId:auth.tenantId,leaseId:"l",jobId:"j",occurrenceId:"o",purpose:"messaging.ingress",holderId:"h",permittedPersonIds:["p"],leaseToken:"synthetic-test-token",revision:"2",leaseUntil:"unused"};
  const context=createLateIngressContext(lease,synchronize);const calls:string[]=[];
  const db={async query<T extends Record<string,unknown>>(sql:string){calls.push(sql);return {rows:[] as T[]};}};
  assert.equal(await context.establish(db,{tenantId:"forged",occurrenceId:"o"},"i"),null);
  assert.equal(calls.length,0);
  await assert.rejects(()=>context.establish(db,{tenantId:auth.tenantId,occurrenceId:"o"},"i"),/lease unavailable/);
  assert.equal(calls.some(c=>c.includes("set_config")),false);
});
const event:EventSnapshot={tenantId:auth.tenantId,occurrenceId:"event-a",revision:2,kind:"one_off",
  timezone:"America/New_York",startsAt:"2026-10-15T17:00:00Z",cancelled:false};
const source={async lockCurrent(){return event;}};
test("next-day event accepts explicit future reminders and rejects past weekday/backfill actions",async()=>{
  const f=recorder(sql=>sql.includes("INSERT INTO messaging_sunday_action")?[{action_key:"event:check"}]:[]);
  assert.equal(await materializeEventReminders(f.tx,auth,event.occurrenceId,
    [{key:"check",dueAt:"2026-10-15T15:00:00Z",expiresAt:event.startsAt}],source,access,{now:fixed}),1);
  assert.equal(f.calls.filter(c=>c.sql.includes("INSERT INTO messaging_sunday_action")).length,1);
  const g=recorder();
  await assert.rejects(()=>materializeEventReminders(g.tx,auth,event.occurrenceId,
    [{key:"friday",dueAt:"2026-10-09T15:00:00Z",expiresAt:event.startsAt}],source,access,{now:fixed}),/must be future/);
  assert.equal(g.calls.length,0);
});
test("late event tick expires work after lock, without preparing publication or sending SMS",async()=>{
  const f=recorder(sql=>sql.includes("SELECT action_key")?[{action_key:"event:check",occurrence_revision:2,expires_at:"2026-10-14T14:59:00Z"}]:[]);
  const result=await tickEventReminders(f.tx,auth,event.occurrenceId,source,{async prepare(){throw new Error("must not run");}},access,{now:fixed});
  assert.equal(result[0]!.outcome,"expired");
  assert.equal(f.calls.some(c=>c.sql.includes("INSERT INTO message_intent")),false);
});
test("missing canonical stop-all row denies; expired submitting recovery never moves attempts to pending",async()=>{
  assert.equal(await createSqlDeliverySafety(contactToken).stopAll(recorder().tx,auth),true);
  const f=recorder(sql=>sql.startsWith("SELECT a.attempt_id")?[{attempt_id:"a",intent_id:"i"}]:[]);
  assert.deepEqual(await recoverExpiredSubmitting(f.tx,auth,access),["i"]);
  assert.match(f.calls[0]!.sql,/lease_until<=clock_timestamp\(\)/);
  assert.equal(f.calls.some(c=>/SET state='pending'/.test(c.sql)),false);
  assert.equal(f.calls.filter(c=>c.sql.includes("SET state='ambiguous'")).length,2);
});
test("lease issuance refuses member DB role, opaque token and exact current scoped row are required",async()=>{
  const f=recorder(()=>[{actor:"seats_app"}]);
  await assert.rejects(()=>claimWorkerLease(f.tx,{tenantId:auth.tenantId,jobId:"j",occurrenceId:"o",purpose:"messaging.dispatch",holderId:"h",permittedPersonIds:["p"]},synchronize),/worker-service role/);
  assert.equal(f.calls.length,1);
  const lease:WorkerLease={tenantId:auth.tenantId,leaseId:"l",jobId:"j",occurrenceId:"o",purpose:"messaging.dispatch",holderId:"h",permittedPersonIds:["p"],leaseToken:"secret-test-token",revision:"2",leaseUntil:"unused"};
  await assert.rejects(()=>requireWorkerLease(recorder().tx,lease,synchronize,"p"),/lease unavailable/);
  const g=recorder(()=>[{lease_token_hash:tokenHash(lease.leaseToken)}]);
  await requireWorkerLease(g.tx,lease,synchronize,"p");
  assert.equal(g.calls[0]!.params.includes(lease.leaseToken),false);
  assert.match(g.calls[0]!.sql,/JOIN domain_outbox/);
  assert.match(g.calls[0]!.sql,/current_user='seats_worker'/);
});
test("missing or forged outbox origin cannot issue a lease; SQL issuer binds exact purpose and server scope",async()=>{
  const f=recorder(sql=>sql.includes("current_user AS actor")?[{actor:"seats_worker"}]:[]);
  const grant=await claimWorkerLease(f.tx,{tenantId:auth.tenantId,jobId:"unknown-job",occurrenceId:"occ",purpose:"messaging.dispatch",holderId:"server-holder",permittedPersonIds:["p"]},synchronize);
  assert.equal(grant,null);
  const insert=f.calls.find(c=>c.sql.includes("INSERT INTO messaging_worker_lease"))!;
  assert.match(insert.sql,/FROM domain_outbox b WHERE b.tenant_id=\$1::uuid AND b.outbox_id=\$3::uuid AND b.intent=\$5/);
  assert.match(insert.sql,/permittedPersonIds/);
  assert.equal(String(insert.params[6]).length,64); // only hash reaches SQL, not raw token
});
test("current-person wait must revalidate persisted lease; absent-purpose has no member fallback",async()=>{
  const lease:WorkerLease={tenantId:auth.tenantId,leaseId:"l",jobId:"j",occurrenceId:"o",purpose:"messaging.dispatch",holderId:"h",permittedPersonIds:["p"],leaseToken:"synthetic-test-token",revision:"2",leaseUntil:"unused"};
  let reads=0;
  const f=recorder(()=>++reads===1?[{lease_token_hash:tokenHash(lease.leaseToken)}]:[]);
  const scoped=createLeasedMessagingAccess({"messaging.dispatch":lease},{async require(){}},synchronize);
  await assert.rejects(()=>scoped.require(f.tx,auth,"messaging.dispatch","p"),/lease unavailable/);
  assert.equal(reads,2);
  const absent=recorder();
  await assert.rejects(()=>scoped.require(absent.tx,auth,"messaging.ingress"),/not leased/);
  assert.equal(absent.calls.length,0);
});
test("missing policy helper throws through caller transaction; no permissive read fallback",async()=>{
  const tx:Tx={async query(){throw new Error("undefined_function");}};
  await assert.rejects(()=>createSqlDeliverySafety(contactToken).stopAll(tx,auth),/undefined_function/);
});
test("assisted queued old recipient is discarded; current owner resolves under stored subject revision, zero subject SMS",async()=>{
  const f=recorder(sql=>sql.includes("FROM assisted_notice")?[{subject_id:"subject",revision:9,owner_id:"current-owner",account_id:null,details:{status:"queued",toKind:"companionship",toId:"old-owner"}}]
    :sql.includes("FROM assisted_companionship")?[{active:true}]:[]);
  const result=await processAssistedNotice(f.tx,auth,{noticeId:"n",subjectId:"subject"},access,{
    async prepare(_tx,_auth,current){assert.equal(current.currentOwnerId,"current-owner");assert.equal(current.subjectRevision,9);return {kind:"dependency_pending"};},
    async linkIntent(){throw new Error("not ready");},
  },{now:fixed});
  assert.equal(result.outcome,"dependency_pending");
  assert.equal(f.calls.some(c=>c.sql.includes("INSERT INTO message_intent")),false);
});
test("cancellation supersedes only older pending/quiet assignment intents, retaining uncertain/sent history",async()=>{
  const f=recorder();await supersedeAssignmentNotices(f.tx,auth.tenantId,"assignment",8);
  assert.match(f.calls[0]!.sql,/state IN \('pending','held_quiet'\)/);
  assert.match(f.calls[0]!.sql,/subject_revision < \$3/);
  assert.deepEqual(f.calls[0]!.params,[auth.tenantId,"assignment",8]);
});
test("EN/ES/pt-BR external sink captures rendered safe assignment/event messages; bigint epochs never round",async()=>{
  const sink=createSyntheticVendor(key);
  for(const locale of ["en","es","pt-BR"] as const)for(const template of ["assignment","event_reminder"]) {
    const rendered=render(template,locale,{});assert.ok(rendered);
    await sink.provider.submit({clientRef:`${template}-${locale}`,to:inbound.senderPhone,body:rendered.text});
  }
  assert.equal(sink.inspect().length,6);
  assert.equal(new Set(sink.inspect().map(r=>r.body)).size,6);
  assert.ok(sink.inspect().every(r=>r.delivery==="synthetic"&&!/undefined|https?:\/\//.test(r.body)));
  assert.throws(()=>safeRevision("9007199254740993"),/Unsupported current revision/);
});
