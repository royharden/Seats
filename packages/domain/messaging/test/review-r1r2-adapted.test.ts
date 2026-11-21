// AUTHOR execution of D36's three source diagnostic scenarios, adapted to REQUIRED new APIs.
// Original reviewer fixture/raw1pass2fail remains immutable in D36 review; this is not independent review.
import assert from "node:assert/strict";
import test from "node:test";
import type { Tx } from "@seats/db";
import { createLeasedMessagingAccess } from "../src/lease-access.ts";
import { tokenHash,type WorkerLease } from "../src/worker-lease.ts";
import { enqueuePublicationNotice,type PublicationNoticeInput } from "../src/publication-notice.ts";
const auth={tenantId:"tenant-a",actorId:"worker",capabilities:["messaging_worker"]};
const lease:WorkerLease={tenantId:auth.tenantId,leaseId:"lease",jobId:"job",occurrenceId:"occurrence",purpose:"messaging.dispatch",
 holderId:"holder",permittedPersonIds:["person"],leaseToken:"synthetic-test-token",revision:"1",leaseUntil:"not-trusted"};
function fixture(){
 const events:string[]=[];const tx:Tx={async query<T extends Record<string,unknown>>(sql:string):Promise<T[]>{
  assert.match(sql,/FOR UPDATE OF l/);events.push("lease-row-lock");return [{lease_token_hash:tokenHash(lease.leaseToken)}] as unknown as T[];
 }};
 const access=createLeasedMessagingAccess({"messaging.dispatch":lease},{async require(){events.push("current-person");}},
  async sameTx=>{assert.equal(sameTx,tx);events.push("canonical-authority-lock");});
 return{tx,access,events};
}
test("D36 adapted positive: current person and second lease check remain",async()=>{
 const f=fixture();await f.access.require(f.tx,auth,"messaging.dispatch","person");
 assert.equal(f.events.filter(e=>e==="current-person").length,1);assert.equal(f.events.filter(e=>e==="lease-row-lock").length,2);
});
test("D36 adapted R1: canonical authority synchronization precedes first lease/fact lock",async()=>{
 const f=fixture();await f.access.require(f.tx,auth,"messaging.dispatch","person");assert.equal(f.events[0],"canonical-authority-lock");
});
test("D36 adapted R2: missing canonical causing outbox rejects before SQL",async()=>{
 const calls:string[]=[];const tx:Tx={async query<T extends Record<string,unknown>>(sql:string):Promise<T[]>{calls.push(sql);return [{intent_id:"intent"}] as unknown as T[];}};
 const bad={tenantId:auth.tenantId,occurrenceId:"occurrence",occurrenceRevision:"1",planRevision:"1",recipientPersonId:"person",
  contactRevision:"1",template:"assignment",templateVersion:"1",params:{},logicalKey:"publication",purpose:"assignment",
  expiresAt:null,locale:"en",consentRevision:"1",recipientAuthorityRevision:"1"} as unknown as PublicationNoticeInput;
 await assert.rejects(()=>enqueuePublicationNotice(tx,auth,bad,{now:()=>new Date("2026-10-14T15:00:00Z")},
  {async lockCurrent(){throw Error("Origin adapter must not run without causing ID");}}),/causing outbox required/);
 assert.equal(calls.length,0);
});
