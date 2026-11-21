/** Stateful SQL protocol doubles; NO real PostgreSQL/RLS/auth/provider/cookies. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createEntryChallengeStore, EntryChallengeStorageUnavailableError } from "../src/entry-challenge-store.ts";
import type { EntryBinding, EntryChallengeTx, EntryProof, EntryActivation } from "../src/entry-challenge-store.ts";
import type { AccountEntryIntent } from "../src/account-entry.ts";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12,"0")}`;
const contact = "+15555550100", user = id(2), code = "in-memory-proof-input";
type Stored = Record<string, unknown> & { state: string; claim_id: string | null; claim_until: number | null; expires_at: string; attempts: number; max_attempts: number; claim_ttl_ms: number };
function harness() {
  const rows = new Map<string, Stored>(); const identities = new Map<string,string>();
  const sqlCalls: Array<{sql:string;params:readonly unknown[];transactionId:number}> = [];
  let transactionId=0;
  let now = Date.parse("2026-10-14T12:00:00Z"), inTransaction = false, missing = false;
  let sends = 0, verifies = 0, activations = 0;
  let sendResult: "sent"|"failed"|"uncertain" = "sent";
  let proof: (b: Readonly<EntryBinding>) => Promise<EntryProof> = async b => ({kind:"verified",challengeId:b.challengeId,flow:b.flow,phone:b.phone,existingUserId:b.existingUserId});
  let activateFails = false, persistIdentity = true;
  let atomicAck: Record<string,unknown> | undefined, flagOnly=false, changedIdentity:string|undefined;
  const tx: EntryChallengeTx = { async query<T extends Record<string,unknown>>(sql:string, params:readonly unknown[]=[]):Promise<T[]> {
    assert.equal(inTransaction,true); sqlCalls.push({sql,params,transactionId}); let result:unknown[] = [];
    if(sql.includes("seats_lock_entry_challenges")){if(missing)throw Error("missing helper");result=[{locked:true}];}
    else if(sql.includes("FROM identity_user")){const found=identities.get(String(params[0]));result=found?[{id:found}]:[];}
    else if(sql.includes("entry:persist")){
      const [challenge,flow,phone,existing,request,allow,expiry,max,ttl]=params;
      if(!rows.has(String(challenge))&&Date.parse(String(expiry))>now){rows.set(String(challenge),{challenge_id:challenge,flow,normalized_phone:phone,
        existing_user_id:existing,request_otp:request,allow_account_creation:allow,expires_at:String(expiry),max_attempts:Number(max),claim_ttl_ms:Number(ttl),
        attempts:0,state:request?"prepared":"no-send",claim_id:null,claim_until:null});result=[{challenge_id:challenge}];}
    }else{
      const row=rows.get(String(params[0])); const live=row&&Date.parse(row.expires_at)>now;
      if(sql.includes("entry:read"))result=live?[{...row}]:[];
      else if(sql.includes("entry:delivery-claim")||sql.includes("entry:verify-claim")){
        const delivery=sql.includes("entry:delivery-claim");
        if(live&&row.state===(delivery?"prepared":"sent")&&(delivery||row.attempts<row.max_attempts)){
          row.state=delivery?"delivery-claimed":"verification-claimed";row.claim_id=String(params[1]);
          row.claim_until=Math.min(Date.parse(row.expires_at),now+row.claim_ttl_ms);if(!delivery)row.attempts++;result=[{challenge_id:params[0]}];}
      }else if(sql.includes("entry:activation-claim")){
        if(live&&row.claim_id===params[1]&&row.state==="verification-claimed"&&Number(row.claim_until)>now){row.state="activation-claimed";result=[{challenge_id:params[0]}];}
      }else if(sql.includes("entry:activation-ack")){
        if(live&&row.state==="consumed"&&row.consumed_user_id===params[1]&&row.claim_id===params[8]
          &&Number(row.claim_until)>now&&row.flow===params[2]&&row.normalized_phone===params[3]
          &&row.existing_user_id===params[4]&&row.request_otp===params[5]&&row.allow_account_creation===params[6]
          &&Date.parse(row.expires_at)===Date.parse(String(params[7])))result=[{challenge_id:params[0]}];
      }else if(sql.includes("entry:settle")){
        if(live&&row.claim_id===params[1]&&row.state===params[2]&&Number(row.claim_until)>now){row.state=String(params[3]);row.consumed_user_id=params[4];row.claim_id=null;row.claim_until=null;result=[{challenge_id:params[0]}];}
      }else if(sql.includes("entry:lost")){
        if(row&&row.claim_until!==null&&row.claim_until<=now&&["delivery-claimed","verification-claimed","activation-claimed"].includes(row.state)){
          row.state=row.state.replace("claimed","uncertain");row.claim_id=null;row.claim_until=null;}
      }else throw Error("unexpected query");
    }
    return result as T[];
  }};
  // Serialized recorder transaction, not evidence of actual database locking.
  let queue:Promise<unknown>=Promise.resolve();
  function transaction<T>(work:(tx:EntryChallengeTx)=>Promise<T>):Promise<T>{
    const task=queue.then(async()=>{inTransaction=true;transactionId++;const snapshot=structuredClone(rows);
      try{return await work(tx);}catch(error){rows.clear();for(const [k,v]of snapshot)rows.set(k,v);throw error;}finally{inTransaction=false;}});
    queue=task.catch(()=>undefined);return task;
  }
  const store=createEntryChallengeStore({transaction,
    async sendOtp(b){assert.equal(inTransaction,false);assert.equal(rows.get(b.challengeId)?.state,"delivery-claimed");sends++;return sendResult;},
    async verifyOtp(b,input){assert.equal(inTransaction,false);assert.equal(input,code);verifies++;return proof(b);},
    async activateVerifiedAccount(b,claim):Promise<EntryActivation|null>{
      assert.equal(inTransaction,false);const row=rows.get(b.challengeId); // trusted adapter gate modeled only
      assert.equal(row?.state,"activation-claimed");assert.equal(row?.claim_id,claim.claimId);
      if(!row||Number(row.claim_until)<=now||identities.get(b.phone)!==(b.existingUserId??undefined))return null;
      activations++;if(activateFails)throw Error("ambiguous cookie handoff");
      const actual=b.existingUserId??user;if(persistIdentity)identities.set(b.phone,actual);
      if(atomicAck){row.state="consumed";row.consumed_user_id=actual;Object.assign(row,atomicAck);}
      if(changedIdentity)identities.set(b.phone,changedIdentity);
      const result={challengeId:b.challengeId,phone:b.phone,flow:b.flow,userId:actual,
        ...((atomicAck||flagOnly)?{consumedInIdentityTransaction:true as const}:{})};return result;}
  });
  const config=()=>({expiresAt:new Date(now+60_000),maxAttempts:2,claimTtlMs:10_000});
  const intent=(flow:"signup"|"signin",n=1):AccountEntryIntent=>({challengeId:id(n),flow,phone:contact,existingUserId:identities.get(contact)??null,
    requestOtp:flow==="signup"||identities.has(contact),allowAccountCreation:flow==="signup"&&!identities.has(contact)});
  return {store,rows,identities,sqlCalls,config,intent,counts:()=>({sends,verifies,activations}),advance:(ms:number)=>{now+=ms;},
    setProof:(fn:typeof proof)=>{proof=fn;},setSend:(result:typeof sendResult)=>{sendResult=result;},missing:()=>{missing=true;},activationFails:()=>{activateFails=true;},
    omitIdentity:()=>{persistIdentity=false;},atomic:(patch:Record<string,unknown>={})=>{atomicAck=patch;},flagOnly:()=>{flagOnly=true;},
    changeIdentityAfterActivation:(value:string)=>{changedIdentity=value;}};
}
test("signup and known signin persist before send/proof; unknown signin stores no-send and cannot activate",async()=>{
  for(const flow of ["signup","signin"] as const){const h=harness();if(flow==="signin")h.identities.set(contact,user);
    const i=h.intent(flow);assert.equal(await h.store.enqueue(i,h.config()),"stored");assert.equal(h.rows.get(i.challengeId)?.state,"sent");
    assert.equal(await h.store.verify({challengeId:i.challengeId,code}),"verified");assert.equal(h.rows.get(i.challengeId)?.state,"consumed");
    assert.deepEqual(h.counts(),{sends:1,verifies:1,activations:1});assert.ok(h.sqlCalls.every(q=>!q.params.includes(code)));
    const consumed=h.sqlCalls.findIndex(q=>q.params[3]==="consumed");assert.ok(consumed>0);
    assert.match(h.sqlCalls[consumed-1]!.sql,/FROM identity_user/);
    assert.equal(h.sqlCalls[consumed]!.transactionId,h.sqlCalls[consumed-1]!.transactionId);}
  const h=harness(),i=h.intent("signin");assert.equal(await h.store.enqueue(i,h.config()),"stored");assert.equal(h.rows.get(i.challengeId)?.state,"no-send");
  assert.equal(await h.store.verify({challengeId:i.challengeId,code}),"unavailable");assert.deepEqual(h.counts(),{sends:0,verifies:0,activations:0});
});
test("duplicate challenge does not resend or change original flow/contact/account binding",async()=>{
  const h=harness(),i=h.intent("signup");await h.store.enqueue(i,h.config());
  assert.equal(await h.store.enqueue(i,h.config()),"unavailable");assert.equal(await h.store.enqueue({...i,phone:"+15555550101"},h.config()),"unavailable");
  assert.equal(await h.store.enqueue({...i,flow:"signin",requestOtp:false,allowAccountCreation:false},h.config()),"unavailable");
  assert.equal(h.counts().sends,1);assert.equal(h.rows.get(i.challengeId)?.flow,"signup");assert.equal(h.rows.get(i.challengeId)?.normalized_phone,contact);
});
test("two competing verifies have one claimant/activation; replay remains unavailable",async()=>{
  const h=harness(),i=h.intent("signup");await h.store.enqueue(i,h.config());let release!:()=>void,started!:()=>void;
  const start=new Promise<void>(r=>{started=r;}),hold=new Promise<void>(r=>{release=r;});
  h.setProof(async b=>{started();await hold;return{kind:"verified",challengeId:b.challengeId,flow:b.flow,phone:b.phone,existingUserId:b.existingUserId};});
  const first=h.store.verify({challengeId:i.challengeId,code});await start;
  assert.equal(await h.store.verify({challengeId:i.challengeId,code}),"unavailable");release();assert.equal(await first,"verified");
  assert.equal(await h.store.verify({challengeId:i.challengeId,code}),"unavailable");assert.equal(h.counts().activations,1);assert.equal(h.counts().verifies,1);
});
test("expired challenge and stale identity binding deny before trusted proof/activation",async()=>{
  for(const change of ["expired","identity"]){const h=harness();h.identities.set(contact,user);const i=h.intent("signin");await h.store.enqueue(i,h.config());
    if(change==="expired")h.advance(60_001);else h.identities.set(contact,id(99));
    assert.equal(await h.store.verify({challengeId:i.challengeId,code}),"unavailable");assert.equal(h.counts().verifies,0);assert.equal(h.counts().activations,0);}
});
test("foreign trusted proof flow/contact/challenge/identity never activates",async()=>{
  for(const patch of [{flow:"signin" as const},{phone:"+15555550101"},{challengeId:id(99)},{existingUserId:id(99)}]){
    const h=harness(),i=h.intent("signup");await h.store.enqueue(i,h.config());h.setProof(async b=>({kind:"verified",challengeId:b.challengeId,flow:b.flow,phone:b.phone,existingUserId:b.existingUserId,...patch}));
    assert.equal(await h.store.verify({challengeId:i.challengeId,code}),"uncertain");assert.equal(h.counts().activations,0);
    assert.equal(await h.store.verify({challengeId:i.challengeId,code}),"unavailable");}
});
test("identity changes during proof invalidate original signin before activation",async()=>{
  const h=harness();h.identities.set(contact,user);const i=h.intent("signin");await h.store.enqueue(i,h.config());
  h.setProof(async b=>{h.identities.set(contact,id(99));return{kind:"verified",challengeId:b.challengeId,flow:b.flow,phone:b.phone,existingUserId:b.existingUserId};});
  assert.equal(await h.store.verify({challengeId:i.challengeId,code}),"unavailable");assert.equal(h.counts().activations,0);
});
test("definite invalid code permits only configured remaining attempt; max attempt stops verifier",async()=>{
  const h=harness(),i=h.intent("signup");await h.store.enqueue(i,h.config());h.setProof(async()=>({kind:"invalid"}));
  assert.equal(await h.store.verify({challengeId:i.challengeId,code}),"unavailable");assert.equal(h.rows.get(i.challengeId)?.state,"sent");
  assert.equal(await h.store.verify({challengeId:i.challengeId,code}),"unavailable");
  assert.equal(await h.store.verify({challengeId:i.challengeId,code}),"unavailable");assert.equal(h.counts().verifies,2);assert.equal(h.counts().activations,0);
});
test("send/proof/activation uncertainty never re-enqueues or reactivates",async()=>{
  for(const stage of ["send","proof","activation"]){const h=harness(),i=h.intent("signup");if(stage==="send")h.setSend("uncertain");
    await h.store.enqueue(i,h.config());if(stage==="proof")h.setProof(async()=>({kind:"uncertain"}));if(stage==="activation")h.activationFails();
    const outcome=await h.store.verify({challengeId:i.challengeId,code});assert.equal(outcome,stage==="send"?"unavailable":"uncertain");
    const before=h.counts();assert.equal(await h.store.enqueue(i,h.config()),"unavailable");assert.equal(await h.store.verify({challengeId:i.challengeId,code}),"unavailable");assert.deepEqual(h.counts(),before);}
});
test("lost/expired verification claim blocks late proof and records explicit uncertainty",async()=>{
  const h=harness(),i=h.intent("signup");await h.store.enqueue(i,h.config());
  h.setProof(async b=>{h.advance(10_001);return{kind:"verified",challengeId:b.challengeId,flow:b.flow,phone:b.phone,existingUserId:b.existingUserId};});
  assert.equal(await h.store.verify({challengeId:i.challengeId,code}),"unavailable");assert.equal(h.counts().activations,0);
  await h.store.markLostClaim(i.challengeId);assert.equal(h.rows.get(i.challengeId)?.state,"verification-uncertain");
  assert.equal(await h.store.verify({challengeId:i.challengeId,code}),"unavailable");
});
test("missing backend helper throws outer rollback before persistence/send",async()=>{
  const h=harness();h.missing();await assert.rejects(()=>h.store.enqueue(h.intent("signup"),h.config()),EntryChallengeStorageUnavailableError);
  assert.equal(h.rows.size,0);assert.deepEqual(h.counts(),{sends:0,verifies:0,activations:0});
});
test("adapter success without current persisted identity cannot consume or repeat activation",async()=>{
  const h=harness(),i=h.intent("signup");await h.store.enqueue(i,h.config());h.omitIdentity();
  assert.equal(await h.store.verify({challengeId:i.challengeId,code}),"uncertain");assert.equal(h.rows.get(i.challengeId)?.state,"activation-uncertain");
  assert.equal(await h.store.verify({challengeId:i.challengeId,code}),"unavailable");assert.equal(h.counts().activations,1);
});
test("numbered0009 entry section pins auth-only role/RLS and immutable binding without credentials/member writes",()=>{
  const migration=readFileSync(new URL("../../../db/migrations/0009_auth_readiness_core.sql",import.meta.url),"utf8");
  const start=migration.indexOf("CREATE FUNCTION public.seats_lock_entry_challenges()");assert.ok(start>=0);
  const sql=migration.slice(start).replace(/^\s*--.*$/gm,"");
  assert.match(sql,/SECURITY INVOKER/);assert.match(sql,/IF session_user <> 'seats_app'/);assert.match(sql,/FORCE ROW LEVEL SECURITY/);
  assert.match(sql,/PRIMARY KEY/);assert.match(sql,/ON public.account_entry_challenge TO seats_app/);assert.match(sql,/entry_challenge_binding BEFORE UPDATE/);
  assert.doesNotMatch(sql,/seats_worker|SECURITY DEFINER|GRANT .*DELETE|CREATE ROLE|otp_code|session_token|INSERT INTO (membership|person|text_consent)/);
});
test("atomic adapter consumption ACK uses persisted same-claim outcome without second consumption",async()=>{
  const h=harness(),i=h.intent("signup");await h.store.enqueue(i,h.config());h.atomic();
  assert.equal(await h.store.verify({challengeId:i.challengeId,code}),"verified");
  assert.equal(h.rows.get(i.challengeId)?.state,"consumed");assert.equal(h.counts().activations,1);
  const ack=h.sqlCalls.findIndex(q=>q.sql.includes("entry:activation-ack"));assert.ok(ack>0);
  assert.match(h.sqlCalls[ack]!.sql,/FOR UPDATE/);assert.match(h.sqlCalls[ack-1]!.sql,/seats_lock_entry_challenges/);
  assert.match(h.sqlCalls[ack+1]!.sql,/FROM identity_user/);assert.equal(h.sqlCalls[ack]!.transactionId,h.sqlCalls[ack+1]!.transactionId);
  assert.equal(h.sqlCalls.some(q=>q.sql.includes("entry:settle")&&q.params[2]==="activation-claimed"),false);
  assert.equal(await h.store.verify({challengeId:i.challengeId,code}),"unavailable");assert.equal(h.counts().activations,1);
});
test("adapter flag alone never selects standalone consume or verifies an unconsumed claim",async()=>{
  const h=harness(),i=h.intent("signup");await h.store.enqueue(i,h.config());h.flagOnly();
  assert.equal(await h.store.verify({challengeId:i.challengeId,code}),"uncertain");
  assert.equal(h.rows.get(i.challengeId)?.state,"activation-claimed");
});
test("atomic ACK rejects foreign/missing original claim, tuple, consumption and expired deadlines",async()=>{
  // State recorder models actual bound SQL predicate; NOT actual PostgreSQL.
  for(const patch of [{claim_id:id(99)},{claim_id:null},{state:"activation-claimed"},{consumed_user_id:id(99)},
    {flow:"signin"},{normalized_phone:"+15555550101"},{existing_user_id:id(99)},
    {request_otp:false},{allow_account_creation:false},{expires_at:"2026-10-14T12:00:59Z"},
    {claim_until:0},{expires_at:"1970-01-01T00:00:00Z"}]){
    const h=harness(),i=h.intent("signup");await h.store.enqueue(i,h.config());h.atomic(patch);
    assert.equal(await h.store.verify({challengeId:i.challengeId,code}),"uncertain");assert.equal(h.counts().activations,1);
    assert.equal(h.sqlCalls.some(q=>q.sql.includes("entry:settle")&&q.params[2]==="activation-claimed"),false);
    assert.equal(await h.store.verify({challengeId:i.challengeId,code}),"unavailable");assert.equal(h.counts().activations,1);
  }
});
test("atomic ACK requires same current persisted identity; known signin remains bound",async()=>{
  for(const change of [false,true]){
    const h=harness();h.identities.set(contact,user);const i=h.intent("signin");await h.store.enqueue(i,h.config());h.atomic();
    if(change)h.changeIdentityAfterActivation(id(99));
    assert.equal(await h.store.verify({challengeId:i.challengeId,code}),change?"uncertain":"verified");
    assert.equal(h.counts().activations,1);
  }
});
test("missionary SQL CHECK missing recorder must be FALSE, not accepted SQL UNKNOWN",()=>{
  // SQL three-valued CHECK model over the exact proposed populated branch;
  // PostgreSQL INSERT/UPDATE still NOTRUN. NULL equality alone yields UNKNOWN.
  const sql=readFileSync(new URL("../../../db/migrations/0009_auth_readiness_core.sql",import.meta.url),"utf8");
  const branch=sql.slice(sql.indexOf("ALTER TABLE people_profile ADD CONSTRAINT missionary_fact_attribution"),sql.indexOf("-- Append-only"));
  assert.match(branch,/missionary_recorded_by = person_id/);
  const missingRecorderResult=false; // fact/time populated, recorder NULL must reject
  const exactBranchResult:boolean|null=/missionary_recorded_by IS NOT NULL/.test(branch)?false:null;
  assert.equal(exactBranchResult,missingRecorderResult,"NULL recorder equality currently produces accepted UNKNOWN");
});
