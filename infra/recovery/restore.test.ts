/** Scripted owned-adapter orchestration. No actual database/backup/restore,
 * live journal protection, operator authority or runtime acceptance. */
import assert from "node:assert/strict";
import test from "node:test";
import {createChoiceJournal,type ChoiceEvent} from "./choice-journal.ts";
import {ScriptedJournalStorage} from "./test-support/scripted-storage.ts";
import {exerciseScriptedRestoreProtocol,restoreIsolated,type RestoreScope,type RestorePorts,type OperatorCheckpointProof} from "./restore.ts";
const id=(n:number)=>`20000000-0000-4000-8000-${String(n).padStart(12,"0")}`;
const micros=(iso:string)=>String(BigInt(Date.parse(iso))*1000n);
type Row=Record<string,unknown>;
async function fixture(){
 const storage=new ScriptedJournalStorage(),keys={encryption:{id:"synthetic-encryption",authorityRef:"synthetic-encryption-authority",bytes:new Uint8Array(32).fill(7)},
  headAuthentication:{id:"synthetic-head",authorityRef:"synthetic-head-authority",bytes:new Uint8Array(32).fill(9)}};
 let journal=createChoiceJournal({storage,keys,binding:{serviceId:id(21),serviceGeneration:"1",targetBindingDigest:"a".repeat(64)},maximumProofEvents:64});
 await journal.initialize();
 const choice=(n:number,kind:ChoiceEvent["kind"],minute:string):ChoiceEvent=>({schema:"seats.choice-journal.v1",journalId:id(1),tenantId:id(2),commandId:id(100+n),subjectId:id(3+n),contactToken:null,
  kind,logicalTime:`2026-10-18T01:${minute}:00.000Z`,references:[{type:"person",id:id(3+n),epoch:String(n+1)}],
  ...(["self-block","leader-unpairing","block-lift"].includes(kind)?{blockSnapshot:{schemaVersion:1 as const,blockId:id(400+n),creatorId:id(3+n),creatorKind:kind==="leader-unpairing"?"leader-unpairing" as const:"member" as const,
   scope:kind==="leader-unpairing"?"leader-unpairing" as const:"person" as const,left:[id(3+n)],right:[id(90)],sourceRefDigest:"a".repeat(64)}}:{})});
 const baseline=await journal.append(choice(0,"consent-grant","00"));
 await journal.append(choice(1,"carrier-stop","02"));await journal.append(choice(2,"app-revoke","01"));
 await journal.append(choice(3,"self-block","03"));await journal.append(choice(4,"guardian-removal","04"));await journal.append(choice(5,"delete","05"));
 const scope:RestoreScope={restoreId:id(20),tenantId:id(2),journalId:id(1),journalGeneration:"1",sourceServiceId:id(21),sourceGeneration:"1",siblingServiceId:id(22),siblingGeneration:"2",
  siblingTargetBindingDigest:"f".repeat(64),backupId:id(23),backupDigest:"a".repeat(64),clockSourceRef:"scripted-db-clock",deadlineEpochMicros:micros("2026-10-18T05:00:00.000Z")};
 const state={now:BigInt(micros("2026-10-18T04:00:00.000Z")),log:[] as string[],replayed:[] as string[],applied:new Set<string>(),fences:0,
  checkpointHook:async()=>{},change:(_phase:string,_value:Row)=>{}};
 function observe<T extends object>(phase:string,value:T):T {state.log.push(phase);state.change(phase,value as Row);return value;}
 const target=(source=false)=>({restoreId:scope.restoreId,serviceId:source?scope.sourceServiceId:scope.siblingServiceId,generation:source?scope.sourceGeneration:scope.siblingGeneration,proofDigest:"b".repeat(64)});
 const ports:RestorePorts={
  async readClock(){return observe("clock",{restoreId:scope.restoreId,sourceRef:scope.clockSourceRef,epochMicros:String(state.now++)});},
  async quiesceAndFence(){state.fences++;return observe("quiesce",{...target(true),fenceRef:"scripted exact source fence",activeWriterIds:[]});},
  async readVerifiedBackup(){return observe("backup",{...target(true),backupId:scope.backupId,backupDigest:scope.backupDigest,capturedEpochMicros:micros("2026-10-18T01:00:00.000Z"),
   anchor:{journalId:scope.journalId,tenantId:scope.tenantId,sequence:baseline.sequence,headHash:baseline.headHash}});},
  async fenceIndependentJournalBeforeRestore(_scope,_backup,challenge){
   state.log.push("external-fence");const p=await journal.prove();
   if(p.binding.serviceGeneration===scope.sourceGeneration){
    const expectedHead={schema:"seats.choice-journal-head.v1" as const,journalId:p.journalId,tenantId:p.tenantId,journalGeneration:p.generation,
     sequence:p.sequence,headHash:p.headHash,headVersion:p.headVersion,...p.binding};
    const nextBinding={serviceId:scope.siblingServiceId,serviceGeneration:scope.siblingGeneration,targetBindingDigest:scope.siblingTargetBindingDigest};
    await journal.fenceForRestore({expectedHead,nextBinding});journal=createChoiceJournal({storage,keys,binding:nextBinding,maximumProofEvents:64});
   }
   return journal.prove(challenge);
  },
  async restoreIsolatedSibling(){return observe("isolated",{...target(),restoredBackupDigest:scope.backupDigest,access:"disabled" as const,sends:"disabled" as const,disclosure:"disabled" as const});},
  async readIndependentJournal(_scope,challenge){state.log.push("journal");return journal.prove(challenge);},
  async replayChoiceTransaction(_scope,event,receipt){state.replayed.push(event.kind);const duplicate=state.applied.has(event.commandId);state.applied.add(event.commandId);
   return observe("replay",{...target(),commandId:event.commandId,eventDigest:receipt.eventDigest,outcome:duplicate?"already-applied" as const:"applied" as const});},
  async reconcilePending(_scope,head){return observe("pending",{...target(),sourceCensus:"complete" as const,sourceCensusDigest:"c".repeat(64),journalHeadHash:head.headHash,unresolvedCommandIds:[]});},
  async reconcileEpochsDeadlinesAndAttempts(_scope,head){return observe("current",{...target(),journalHeadHash:head.headHash,epochDigest:"d".repeat(64),checkedEpochMicros:String(state.now),unresolvedAttemptIds:[],unsafeQueuedCommandIds:[],staleGrantIds:[]});},
  async createAndVerifySiblingProtection(_scope,head){return observe("protection",{...target(),backupId:id(24),backupDigest:"e".repeat(64),capturedEpochMicros:String(state.now),anchor:{...head},storageAuthorityRef:"scripted-own-sibling-backup"});},
  async obtainCurrentOperatorCheckpoint(_scope,summaryDigest){await state.checkpointHook();return observe("operator",{...target(),checkpointId:id(25),operatorId:id(26),authorityRevision:"scripted-current-authority",
   summaryDigest,observedEpochMicros:String(state.now),validUntilEpochMicros:String(state.now+1000000n)});},
  async persistOperatorCheckpoint(_scope,proof){return observe("checkpoint-write",{...target(),checkpointId:proof.checkpointId,summaryDigest:proof.summaryDigest});},
  async holdRestore(){return observe("hold",target());}
 };
 return{scope,ports,state,storage,get journal(){return journal;},choice,run(){return exerciseScriptedRestoreProtocol(scope,ports);}};
}

test("scripted restore drives real port methods in order, replays logical order and never enables access/sends",async()=>{
 const h=await fixture(),result=await h.run();assert.equal(result.state,"awaiting-separate-authorized-resume");assert.equal(result.assurance,"scripted-protocol");assert.equal(result.resumed,false);
 assert.deepEqual(h.state.replayed,["app-revoke","carrier-stop","self-block","guardian-removal","delete"]);
 const log=h.state.log;for(const [before,after] of [["quiesce","backup"],["backup","external-fence"],["external-fence","isolated"],["isolated","journal"],["journal","replay"],["replay","pending"],["pending","current"],["current","protection"],["protection","operator"],["operator","checkpoint-write"]])assert.ok(log.indexOf(before!)<log.indexOf(after!));
 assert.equal("resume" in h.ports,false);assert.equal("enableSends" in h.ports,false);assert.equal(h.state.applied.size,5);
 const again=await h.run();assert.equal(again.state,"awaiting-separate-authorized-resume");assert.equal(h.state.applied.size,5,"duplicate replay remains idempotent at the actual transaction port");
});

test("production orchestration refuses scripted/unqualified independent head despite matching proof JSON",async()=>{
 const h=await fixture(),result=await restoreIsolated(h.scope,h.ports);assert.equal(result.state,"held");assert.equal(result.phase,"external-fence");assert.equal(result.resumed,false);
 assert.equal(h.state.log.includes("isolated"),false);
 assert.equal(h.state.replayed.length,0);assert.equal(h.state.log.includes("operator"),false);
});

for(const [name,phase,change] of [
 ["future source generation","quiesce",(v:Row)=>{v.generation="2";}],
 ["stale source generation","quiesce",(v:Row)=>{v.generation="0";}],
 ["old writer still active","quiesce",(v:Row)=>{v.activeWriterIds=[id(99)];}],
 ["wrong backup digest","backup",(v:Row)=>{v.backupDigest="f".repeat(64);}],
 ["foreign backup source","backup",(v:Row)=>{v.serviceId=id(90);}],
 ["missing backup anchor","backup",(v:Row)=>{v.anchor=null;}],
 ["wrong backup anchor hash","backup",(v:Row)=>{(v.anchor as Row).headHash="f".repeat(64);}],
 ["public sibling access","isolated",(v:Row)=>{v.access="enabled";}],
 ["sibling sends enabled","isolated",(v:Row)=>{v.sends="enabled";}],
 ["sibling disclosure enabled","isolated",(v:Row)=>{v.disclosure="enabled";}],
 ["future sibling writer generation","replay",(v:Row)=>{v.generation="3";}],
 ["old sibling writer generation","replay",(v:Row)=>{v.generation="1";}],
 ["unresolved preappend pending","pending",(v:Row)=>{v.unresolvedCommandIds=[id(99)];}],
 ["unknown lost pending census","pending",(v:Row)=>{v.sourceCensus="unknown";}],
 ["ambiguous provider attempt","current",(v:Row)=>{v.unresolvedAttemptIds=[id(99)];}],
 ["stale queued message","current",(v:Row)=>{v.unsafeQueuedCommandIds=[id(99)];}],
 ["stale contact/session/guardian grant","current",(v:Row)=>{v.staleGrantIds=[id(99)];}],
 ["no sibling own backup","protection",(v:Row)=>{v.serviceId=id(21);}],
 ["old backup called new protection","protection",(v:Row)=>{v.backupId=id(23);}],
 ["operator lacks current authority","operator",(v:Row)=>{v.authorityRevision="";}],
 ["expired operator checkpoint","operator",(v:Row)=>{v.validUntilEpochMicros="1";}],
 ["wrong operator summary","operator",(v:Row)=>{v.summaryDigest="f".repeat(64);}],
] as const)test(`what_bug_this_catches: ${name} leaves the restore held`,async()=>{
 const h=await fixture();h.state.change=(p,value)=>{if(p===phase)change(value);};const result=await h.run();assert.equal(result.state,"held");assert.equal(result.resumed,false);
 assert.equal(h.state.log.includes("checkpoint-write"),false);assert.equal(result.holdObserved,true);
});

test("missing external watermark holds before database restore; no absence-as-consent replay",async()=>{
 const h=await fixture();h.storage.head=null;const result=await h.run();assert.equal(result.phase,"external-fence");assert.equal(result.state,"held");assert.equal(h.state.replayed.length,0);
});

test("an operator boolean is not a current operator checkpoint proof",async()=>{
 const h=await fixture();h.ports.obtainCurrentOperatorCheckpoint=async()=>true as unknown as OperatorCheckpointProof;
 const result=await h.run();assert.equal(result.phase,"operator-checkpoint");assert.equal(result.state,"held");assert.equal(result.resumed,false);
});

test("new external choice during operator wait invalidates old checkpoint instead of silently resuming",async()=>{
 const h=await fixture();h.state.checkpointHook=async()=>{await h.journal.append(h.choice(8,"contact-revoke","06"));};
 const result=await h.run();assert.equal(result.phase,"final-head");assert.equal(result.state,"held");assert.equal(h.state.log.includes("checkpoint-write"),false);
});

test("postcheckpoint deadline/epoch drift and resurfaced pending commands are rechecked",async()=>{
 const h=await fixture();let operator=false;h.state.change=(phase,v)=>{if(phase==="operator")operator=true;if(operator&&phase==="current")v.unsafeQueuedCommandIds=[id(90)];};
 const result=await h.run();assert.equal(result.phase,"final-currentness");assert.equal(result.state,"held");
});

test("exact microsecond deadline rejects the first instant at the deadline without rounding",async()=>{
 const h=await fixture();h.state.now=BigInt(h.scope.deadlineEpochMicros);const result=await h.run();assert.equal(result.state,"held");assert.equal(result.phase,"scope");
 assert.equal(h.state.log.includes("quiesce"),false);
});

test("mixed UTC3/6 logical strings replay by exact micros then sequence, not lexical width",async()=>{
 const h=await fixture();
 await h.journal.append({...h.choice(8,"carrier-start","06"),logicalTime:"2026-10-18T03:00:00.123Z"});
 await h.journal.append({...h.choice(9,"consent-grant","06"),logicalTime:"2026-10-18T03:00:00.123000Z"});
 await h.journal.append({...h.choice(10,"authority-revoke","06"),logicalTime:"2026-10-18T03:00:00.123001Z"});
 const result=await h.run();assert.equal(result.state,"awaiting-separate-authorized-resume");assert.deepEqual(h.state.replayed.slice(-3),["carrier-start","consent-grant","authority-revoke"]);
});

test("a future logical event within the same millisecond remains held without Date.parse truncation",async()=>{
 const h=await fixture();await h.journal.append({...h.choice(8,"carrier-start","06"),logicalTime:"2026-10-18T04:00:00.000999Z"});
 const result=await h.run();assert.equal(result.state,"held");assert.equal(result.phase,"replay");assert.ok(!h.state.replayed.includes("carrier-start"));
});

test("ambiguous replay/final checkpoint/hold writes remain explicit and never auto retry",async()=>{
 const h=await fixture();h.state.change=(phase)=>{if(phase==="checkpoint-write"||phase==="hold")throw Error("scripted uncertain operation");};
 const result=await h.run();assert.equal(result.state,"held");assert.equal(result.phase,"checkpoint-write");assert.equal(result.holdObserved,false);assert.equal(result.checkpointId,null);assert.equal(result.resumed,false);
});

test("a held restore keeps the stopped-step token and adds no blocked-reason narrative",async()=>{
 const h=await fixture();h.state.now=BigInt(h.scope.deadlineEpochMicros);const result=await h.run();
 assert.equal(result.state,"held");assert.equal(result.phase,"scope");assert.equal(result.resumed,false);
 assert.deepEqual(Object.keys(result).sort(),["assurance","checkpointId","holdObserved","phase","resumed","state","summaryDigest"]);
 assert.equal("reason" in result,false);assert.equal(JSON.stringify(result).includes("because"),false);
});
