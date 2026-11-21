// R1 focused source/protocol controls. No actual PostgreSQL, mutex or role execution.
import assert from "node:assert/strict";
import test from "node:test";
import type { Tx } from "@seats/db";
import { claimWorkerLease,requireWorkerLease,tokenHash,type WorkerLease,type WorkerAuthoritySynchronization,type MessagingPurpose } from "../src/worker-lease.ts";
import { createLeasedMessagingAccess } from "../src/lease-access.ts";
import { createLateIngressContext } from "../src/late-ingress-context.ts";
const auth={tenantId:"tenant-a",actorId:"worker",capabilities:["messaging_worker"]};
const lease:WorkerLease={tenantId:auth.tenantId,leaseId:"lease",jobId:"job",occurrenceId:"occurrence",purpose:"messaging.dispatch",
  holderId:"holder",permittedPersonIds:["person"],leaseToken:"synthetic-token",revision:"1",leaseUntil:"not-trusted"};
function fixture() {
  const events:string[]=[];let reads=0,expire=false;
  const tx:Tx={async query<T extends Record<string,unknown>>(sql:string):Promise<T[]> {
    assert.match(sql,/FOR UPDATE OF l/);events.push("lease-row-lock");
    return (++reads>1&&expire?[]:[{lease_token_hash:tokenHash(lease.leaseToken)}]) as unknown as T[];
  }};
  const synchronize:WorkerAuthoritySynchronization=async sameTx=>{assert.equal(sameTx,tx);events.push("canonical-sync");};
  return {tx,events,synchronize,expire:()=>{expire=true;}};
}
test("R1 current-person path synchronizes before first lease lock and retains post-await lease recheck",async()=>{
  // what_bug_this_catches: canonical authority mutex acquired after a lease/fact row lock.
  const f=fixture();const access=createLeasedMessagingAccess({"messaging.dispatch":lease},{async require(tx){assert.equal(tx,f.tx);f.events.push("current-person");}},f.synchronize);
  await access.require(f.tx,auth,"messaging.dispatch","person");
  assert.deepEqual(f.events,["canonical-sync","lease-row-lock","current-person","canonical-sync","lease-row-lock"]);
});
test("R1 every purpose-only entry synchronizes even without a recipient callback",async()=>{
  // what_bug_this_catches: worker initial purpose-only check silently skipping canonical synchronization.
  for(const purpose of ["messaging.dispatch","messaging.ingress","messaging.callback","messaging.reconcile","messaging.schedule"] as MessagingPurpose[]) {
    const f=fixture();const current={...lease,purpose};const access=createLeasedMessagingAccess({[purpose]:current},
      {async require(){throw new Error("No person was requested");}},f.synchronize);
    await access.require(f.tx,auth,purpose);assert.deepEqual(f.events,["canonical-sync","lease-row-lock"]);
  }
});
test("R1 missing or failed canonical synchronization denies BEFORE any owned lease SQL",async()=>{
  const f=fixture();const request={tenantId:lease.tenantId,jobId:lease.jobId,occurrenceId:lease.occurrenceId,purpose:lease.purpose,
    holderId:lease.holderId,permittedPersonIds:lease.permittedPersonIds};
  for(const sync of [undefined as unknown as WorkerAuthoritySynchronization,async()=>{throw Error("helper unavailable");}]) {
    await assert.rejects(()=>requireWorkerLease(f.tx,lease,sync),/synchronization required|helper unavailable/);
    await assert.rejects(()=>claimWorkerLease(f.tx,request,sync),/synchronization required|helper unavailable/);
  }
  assert.equal(f.events.length,0);
});
test("R1 recipient wait expiry still fails the second actual lease check",async()=>{
  const f=fixture();const access=createLeasedMessagingAccess({"messaging.dispatch":lease},{async require(){f.events.push("current-person");f.expire();}},f.synchronize);
  await assert.rejects(()=>access.require(f.tx,auth,"messaging.dispatch","person"),/lease unavailable/);
  assert.deepEqual(f.events,["canonical-sync","lease-row-lock","current-person","canonical-sync","lease-row-lock"]);
});
test("R1 issuance gate precedes role/origin SQL and preserves missing-origin denial",async()=>{
  const events:string[]=[];
  const tx:Tx={async query<T extends Record<string,unknown>>(sql:string):Promise<T[]> {
    events.push(sql.includes("current_user AS actor")?"worker-role":"canonical-origin-insert");
    if(sql.includes("INSERT INTO")){assert.match(sql,/FROM domain_outbox/);assert.match(sql,/b.intent=\$5/);}
    return (sql.includes("current_user AS actor")?[{actor:"seats_worker"}]:[]) as unknown as T[];
  }};
  const result=await claimWorkerLease(tx,{tenantId:lease.tenantId,jobId:lease.jobId,occurrenceId:lease.occurrenceId,purpose:lease.purpose,
    holderId:lease.holderId,permittedPersonIds:lease.permittedPersonIds},async sameTx=>{assert.equal(sameTx,tx);events.push("canonical-sync");});
  assert.equal(result,null);assert.deepEqual(events,["canonical-sync","worker-role","canonical-origin-insert"]);
});
test("R1 late pre-RLS context synchronizes before lease/fact reads using SAME underlying SQL transaction",async()=>{
  const events:string[]=[];const ingressLease={...lease,purpose:"messaging.ingress" as const};
  const db={async query<T extends Record<string,unknown>>(sql:string):Promise<{rows:T[]}> {
    let rows:Record<string,unknown>[]=[];
    if(sql.includes("FOR UPDATE OF l")){events.push("lease-row-lock");rows=[{lease_token_hash:tokenHash(lease.leaseToken)}];}
    else if(sql.includes("set_config"))events.push("verified-tenant-context");
    else if(sql.includes("FROM messaging_ingress")){events.push("original-ingress");rows=[{sender_person_id:"person",receiver_id:"receiver",receiver_key:"configured"}];}
    else if(sql.includes("seats_lock_messaging_receiver")){events.push("receiver-lock");rows=[{receiver_id:"receiver"}];}
    else if(sql==="SELECT canonical_sync_double")events.push("canonical-sync");else throw Error(sql);
    return {rows:rows as T[]};
  }};
  const context=createLateIngressContext(ingressLease,async tx=>{await tx.query("SELECT canonical_sync_double");});
  assert.deepEqual(await context.establish(db,{tenantId:lease.tenantId,occurrenceId:lease.occurrenceId!},"inbound"),
    {tenantId:lease.tenantId,actorId:"person",receiverId:"receiver"});
  assert.deepEqual(events,["canonical-sync","lease-row-lock","verified-tenant-context","original-ingress","receiver-lock","canonical-sync","lease-row-lock"]);
});
