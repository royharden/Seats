/** Worker lease SQL RPC controls with doubles, no actual worker role/RLS/storage. */
import assert from "node:assert/strict";
import {test} from "node:test";
import type {Tx} from "@seats/db";
import {requireMessagingPurpose,readCurrentMessagingRecipient,MessagingAuthorityUnavailableError} from "../src/current-worker-recipient.ts";
const PERSON="10000000-0000-4000-8000-000000000012",WARD="10000000-0000-4000-8000-000000000001";
const OCC="10000000-0000-4000-8000-000000000002",LEASE="10000000-0000-4000-8000-000000000003";
const input={sourceOutboxId:LEASE,leaseId:LEASE,leaseToken:"synthetic-only-opaque-token",holderId:"worker-one",tenantId:WARD,occurrenceId:OCC,purpose:"messaging.dispatch" as const,personId:PERSON,expectedRevocationRevision:"7"};
function h(){const state={lease:true,stopped:false,epoch:true,reads:0,audience:"requester",about:[PERSON],job:LEASE,permitted:[PERSON],changeOnRecheck:false};const tx:Tx={async query<T extends Record<string,unknown>>(sql:string):Promise<T[]>{let rows:unknown[]=[];
 if(sql.includes("seats_require_messaging_purpose")){state.reads++;rows=state.lease?[{tenant_id:WARD,occurrence_id:OCC,revocation_revision:"7",permitted_person_ids:state.permitted,job_id:state.job,recipient_audience:state.audience,about_person_ids:state.changeOnRecheck&&state.reads>1?[LEASE]:state.about}]:[];}
 else if(sql.includes("SELECT timezone"))rows=[{timezone:"America/New_York"}];
 else if(sql.includes("FROM people_profile"))rows=[{person_id:PERSON,given_name:"Synthetic",birth_date:"1980-01-01",sex:"female",car_seat_need:"none",account_state:"claimed",message_language:"en",household_notices:true,revision:1}];
 else if(sql.includes("SELECT value, state FROM contact_point"))rows=[{value:"+15555550101",state:"verified"}];
 else if(sql.includes("SELECT state, route"))rows=[{state:state.stopped?"stopped":"given",route:"web",recorded_by:PERSON}];
 else if(sql.includes("household_member"))rows=[];
 else if(sql.includes("contact_revision"))rows=[{contact_revision:state.epoch?"8":null,consent_revision:"9",membership_revision:"10"}];
 else throw Error("unexpected SQL");return rows as T[];}};return{tx,state};}
const clock={now:()=>new Date("2026-10-17T12:00:00Z")};
test("actual scoped SQL lease binds sameTx, current canonical consent and monotonic revisions",async()=>{
 const f=h(),g=await requireMessagingPurpose(f.tx,input);assert.ok(g);
 const current=await readCurrentMessagingRecipient(f.tx,g,{personId:PERSON,aboutPersonIds:[PERSON]},clock);assert.ok(current);
 assert.equal(current.contactRevision,"8");assert.equal(current.consentRevision,"9");assert.equal(current.recipientAuthorityRevision,"10");assert.equal(f.state.reads,2);
 assert.equal(await readCurrentMessagingRecipient(f.tx,{...g},{personId:PERSON,aboutPersonIds:[PERSON]},clock),null);
 assert.equal(await readCurrentMessagingRecipient(h().tx,g,{personId:PERSON,aboutPersonIds:[PERSON]},clock),null);
});
test("current STOP and unapplied canonical epochs hold without inventing send permission",async()=>{
 const f=h(),g=await requireMessagingPurpose(f.tx,input);assert.ok(g);f.state.stopped=true;
 assert.equal(await readCurrentMessagingRecipient(f.tx,g,{personId:PERSON,aboutPersonIds:[PERSON]},clock),null);
 f.state.stopped=false;f.state.epoch=false;assert.equal(await readCurrentMessagingRecipient(f.tx,g,{personId:PERSON,aboutPersonIds:[PERSON]},clock),null);
});
test("missing/revoked lease, unsupported purpose and out-of-scope subject hold",async()=>{
 const f=h();f.state.lease=false;assert.equal(await requireMessagingPurpose(f.tx,input),null);
 f.state.lease=true;assert.equal(await requireMessagingPurpose(f.tx,{...input,purpose:"member" as "messaging.dispatch"}),null);
 const g=await requireMessagingPurpose(f.tx,input);assert.ok(g);
 assert.equal(await readCurrentMessagingRecipient(f.tx,g,{personId:PERSON,aboutPersonIds:[LEASE]},clock),null);
});
test("missing worker SQL function propagates rollback-required error instead of continuing aborted Tx",async()=>{
 const tx:Tx={query:async()=>{throw Error("42883 missing function");}};
 await assert.rejects(requireMessagingPurpose(tx,input),MessagingAuthorityUnavailableError);
});

test("driver uses own current consent but distinct stored rider subject scope",async()=>{
 // what_bug_this_catches: singleton recipient lease incorrectly requires every rider to be the recipient.
 const f=h();f.state.audience="driver";f.state.about=[OCC];
 const g=await requireMessagingPurpose(f.tx,input);assert.ok(g);
 assert.deepEqual(g.permittedPersonIds,[PERSON]);assert.deepEqual(g.permittedAboutPersonIds,[OCC]);
 const current=await readCurrentMessagingRecipient(f.tx,g,{personId:PERSON,aboutPersonIds:[OCC]},clock);
 assert.deepEqual(current?.eligibleAboutPersonIds,[OCC]);
 f.state.stopped=true;
 assert.equal(await readCurrentMessagingRecipient(f.tx,g,{personId:PERSON,aboutPersonIds:[OCC]},clock),null);
});

test("requester never inherits driver's source disclosure for an unrelated rider",async()=>{
 const f=h();f.state.about=[OCC];const g=await requireMessagingPurpose(f.tx,input);assert.ok(g);
 assert.equal(await readCurrentMessagingRecipient(f.tx,g,{personId:PERSON,aboutPersonIds:[OCC]},clock),null);
});

test("recheck denies changed stored subjects instead of carrying earlier scope forward",async()=>{
 const f=h();f.state.changeOnRecheck=true;const g=await requireMessagingPurpose(f.tx,input);assert.ok(g);
 assert.equal(await readCurrentMessagingRecipient(f.tx,g,{personId:PERSON,aboutPersonIds:[PERSON]},clock),null);
});

test("caller cannot enlarge, subset or duplicate stored about scope",async()=>{
 const f=h(),g=await requireMessagingPurpose(f.tx,input);assert.ok(g);
 for(const about of [[],[PERSON,LEASE],[PERSON,PERSON],[LEASE]])
   assert.equal(await readCurrentMessagingRecipient(f.tx,g,{personId:PERSON,aboutPersonIds:about},clock),null);
});

for(const mutation of ["job","audience","permitted","duplicate-subject","missing-subject"])
test(`SQL proof fails closed on ${mutation}`,async()=>{
 const f=h();
 if(mutation==="job")f.state.job=OCC;
 if(mutation==="audience")f.state.audience="companionship";
 if(mutation==="permitted")f.state.permitted=[PERSON,OCC];
 if(mutation==="duplicate-subject")f.state.about=[PERSON,PERSON];
 if(mutation==="missing-subject")f.state.about=[];
 assert.equal(await requireMessagingPurpose(f.tx,input),null);
});

test("guardian revocation re-evaluates canonical planNotices with unchanged recipient epochs",async()=>{
 const base=h();base.state.about=[OCC];
 let guardian=true;
 const tx:Tx={async query<T extends Record<string,unknown>>(sql:string,args:readonly unknown[]=[]):Promise<T[]>{
   if(sql.includes("FROM people_profile")) {
     const ids=args[0] as string[];
     return ids.map(person_id=>({person_id,given_name:person_id===OCC?"Child":"Guardian",
       birth_date:person_id===OCC?"2015-01-01":"1980-01-01",sex:"female",car_seat_need:"none",
       account_state:person_id===OCC?"record":"claimed",message_language:"en",household_notices:true,revision:1})) as unknown as T[];
   }
   if(sql.includes("FROM guardian_link"))return (guardian?[{adult_id:PERSON,notices_on:true}]:[]) as unknown as T[];
   return base.tx.query<T>(sql,args);
 }};
 const grant=await requireMessagingPurpose(tx,input);assert.ok(grant);
 assert.ok(await readCurrentMessagingRecipient(tx,grant,{personId:PERSON,aboutPersonIds:[OCC]},clock));
 guardian=false; // no contact/consent/member revision changes accompany this relation loss
 assert.equal(await readCurrentMessagingRecipient(tx,grant,{personId:PERSON,aboutPersonIds:[OCC]},clock),null);
});
