/** Ordered restore orchestration over OWNED server adapters. Adapters perform
 * actual quiesce/backup/restore/transaction/protection/auth operations; their
 * implementation and target qualification remain required integrations.
 * No JSON clone is a restore and no boolean is an operator checkpoint.
 * This module has NO resume/access/send enabling method. Even a completed
 * checkpoint awaits a separate authorized resume after current checks.
 */
import { randomUUID } from "node:crypto";
import { digestChoiceEvent, choiceLogicalTimeMicros, isJournalDecimal, isJournalUuid, journalCanonicalJson, journalSha256,
 parseChoiceEvent, parseJournalReceipt, readVerifiedJournalProof,
 type ChoiceEvent, type JournalProof, type JournalReceipt } from "./choice-journal.ts";

export interface RestoreScope {
 readonly restoreId:string;readonly tenantId:string;readonly journalId:string;readonly journalGeneration:string;
 readonly sourceServiceId:string;readonly sourceGeneration:string;readonly siblingServiceId:string;readonly siblingGeneration:string;
 readonly siblingTargetBindingDigest:string;readonly backupId:string;readonly backupDigest:string;readonly clockSourceRef:string;readonly deadlineEpochMicros:string;
}
export interface JournalAnchor {readonly journalId:string;readonly tenantId:string;readonly sequence:string;readonly headHash:string}
interface TargetObservation {readonly restoreId:string;readonly serviceId:string;readonly generation:string;readonly proofDigest:string}
export interface RestoreClock {readonly restoreId:string;readonly sourceRef:string;readonly epochMicros:string}
export interface QuiesceProof extends TargetObservation {readonly fenceRef:string;readonly activeWriterIds:readonly string[]}
export interface BackupProof extends TargetObservation {readonly backupId:string;readonly backupDigest:string;readonly capturedEpochMicros:string;readonly anchor:JournalAnchor}
export interface IsolatedSiblingProof extends TargetObservation {readonly restoredBackupDigest:string;readonly access:"disabled";readonly sends:"disabled";readonly disclosure:"disabled"}
export interface ReplayProof extends TargetObservation {readonly commandId:string;readonly eventDigest:string;readonly outcome:"applied"|"already-applied"}
export interface PendingReconciliationProof extends TargetObservation {
 readonly sourceCensus:"complete"|"unknown";readonly sourceCensusDigest:string;readonly journalHeadHash:string;readonly unresolvedCommandIds:readonly string[];
}
export interface CurrentnessProof extends TargetObservation {
 readonly journalHeadHash:string;readonly epochDigest:string;readonly checkedEpochMicros:string;
 readonly unresolvedAttemptIds:readonly string[];readonly unsafeQueuedCommandIds:readonly string[];readonly staleGrantIds:readonly string[];
}
export interface ProtectionProof extends BackupProof {readonly storageAuthorityRef:string}
export interface OperatorCheckpointProof extends TargetObservation {
 readonly checkpointId:string;readonly operatorId:string;readonly authorityRevision:string;readonly summaryDigest:string;
 readonly observedEpochMicros:string;readonly validUntilEpochMicros:string;
}
export interface CheckpointWriteProof extends TargetObservation {readonly checkpointId:string;readonly summaryDigest:string}
export interface RestorePorts {
 readClock(scope:RestoreScope):Promise<RestoreClock>;
 quiesceAndFence(scope:RestoreScope):Promise<QuiesceProof>;
 readVerifiedBackup(scope:RestoreScope):Promise<BackupProof>;
 /** Advance the actual authenticated external service fence BEFORE restoring
  * any DB. Return a fresh, challenge-bound proof from the rebound journal. */
 fenceIndependentJournalBeforeRestore(scope:RestoreScope,backup:BackupProof,challenge:string):Promise<JournalProof>;
 restoreIsolatedSibling(scope:RestoreScope,backup:BackupProof):Promise<IsolatedSiblingProof>;
 readIndependentJournal(scope:RestoreScope,challenge:string):Promise<JournalProof>;
 /** The adapter must open/own the genuine original DB Tx per command and use
  * canonical pending/replay/idempotency/authority guards, never a copied grant. */
 replayChoiceTransaction(scope:RestoreScope,event:ChoiceEvent,receipt:JournalReceipt):Promise<ReplayProof>;
 reconcilePending(scope:RestoreScope,head:JournalAnchor):Promise<PendingReconciliationProof>;
 reconcileEpochsDeadlinesAndAttempts(scope:RestoreScope,head:JournalAnchor):Promise<CurrentnessProof>;
 createAndVerifySiblingProtection(scope:RestoreScope,head:JournalAnchor):Promise<ProtectionProof>;
 obtainCurrentOperatorCheckpoint(scope:RestoreScope,summaryDigest:string):Promise<OperatorCheckpointProof|null>;
 persistOperatorCheckpoint(scope:RestoreScope,proof:OperatorCheckpointProof):Promise<CheckpointWriteProof>;
 holdRestore(scope:RestoreScope,phase:string):Promise<TargetObservation>;
}
export interface RestoreResult {
 readonly state:"held"|"awaiting-separate-authorized-resume";readonly assurance:"owned-adapter-orchestration"|"scripted-protocol";
 readonly phase:string;readonly resumed:false;readonly holdObserved:boolean;readonly summaryDigest:string|null;readonly checkpointId:string|null;
}
const hash=(v:unknown):v is string=>typeof v==="string"&&/^[0-9a-f]{64}$/.test(v);
const decimal0=(v:unknown):v is string=>v==="0"||isJournalDecimal(v);
const text=(v:unknown):v is string=>typeof v==="string"&&!!v.trim();
class RestoreHeld extends Error{}
function fail():never{throw new RestoreHeld("Restore remains held.");}
function validScope(s:RestoreScope):boolean{return !!s&&[s.restoreId,s.tenantId,s.journalId,s.sourceServiceId,s.siblingServiceId,s.backupId].every(isJournalUuid)
 &&s.sourceServiceId!==s.siblingServiceId&&[s.sourceGeneration,s.siblingGeneration,s.journalGeneration,s.deadlineEpochMicros].every(isJournalDecimal)
 &&BigInt(s.siblingGeneration)===BigInt(s.sourceGeneration)+1n&&hash(s.backupDigest)&&hash(s.siblingTargetBindingDigest)&&text(s.clockSourceRef);}
function target(value:TargetObservation,s:RestoreScope,service:string,generation:string):boolean{return !!value&&value.restoreId===s.restoreId
 &&value.serviceId===service&&value.generation===generation&&hash(value.proofDigest);}
function anchor(a:JournalAnchor,s:RestoreScope):boolean{return !!a&&a.journalId===s.journalId&&a.tenantId===s.tenantId&&decimal0(a.sequence)&&hash(a.headHash);}
const sameAnchor=(a:JournalAnchor,b:JournalAnchor)=>journalCanonicalJson(a)===journalCanonicalJson(b);

async function orchestrate(input:RestoreScope,submittedPorts:RestorePorts,scripted:boolean):Promise<RestoreResult>{
 const s=Object.freeze(structuredClone(input)),assurance=scripted?"scripted-protocol" as const:"owned-adapter-orchestration" as const;
 // Retain owned method receivers before any await, never operation callbacks
 // supplied in a browser DTO or mutable post-admission options object.
 const names=["readClock","quiesceAndFence","readVerifiedBackup","fenceIndependentJournalBeforeRestore","restoreIsolatedSibling","readIndependentJournal","replayChoiceTransaction","reconcilePending",
  "reconcileEpochsDeadlinesAndAttempts","createAndVerifySiblingProtection","obtainCurrentOperatorCheckpoint","persistOperatorCheckpoint","holdRestore"] as const;
 const ports=Object.fromEntries(names.map(k=>[k,submittedPorts[k].bind(submittedPorts)])) as unknown as RestorePorts;
 let phase="scope",minimumNow=0n,summaryDigest:string|null=null,checkpointId:string|null=null;
 const clock=async()=>{const value=await ports.readClock(s);if(!value||value.restoreId!==s.restoreId||value.sourceRef!==s.clockSourceRef||!isJournalDecimal(value.epochMicros))fail();
  const now=BigInt(value.epochMicros);if(now<minimumNow||now>=BigInt(s.deadlineEpochMicros))fail();minimumNow=now;return now;};
 const checkJournal=(received:JournalProof,challenge:string)=>{const proof=scripted?received:readVerifiedJournalProof(received,{journalId:s.journalId,tenantId:s.tenantId,generation:s.journalGeneration,challenge});
  if(!proof||proof.journalId!==s.journalId||proof.tenantId!==s.tenantId||proof.generation!==s.journalGeneration||proof.pending!==null
   ||proof.binding.serviceId!==s.siblingServiceId||proof.binding.serviceGeneration!==s.siblingGeneration||proof.binding.targetBindingDigest!==s.siblingTargetBindingDigest
   ||!decimal0(proof.sequence)||!hash(proof.headHash)||BigInt(proof.sequence)!==BigInt(proof.entries.length))fail();
  for(const entry of proof.entries)if(!parseChoiceEvent(entry.event)||!parseJournalReceipt(entry.receipt)||entry.event.journalId!==s.journalId||entry.event.tenantId!==s.tenantId
   ||entry.receipt.commandId!==entry.event.commandId||entry.receipt.eventDigest!==digestChoiceEvent(entry.event))fail();
  return proof;};
 const currentJournal=async()=>{const challenge=randomUUID();return checkJournal(await ports.readIndependentJournal(s,challenge),challenge);};
 try{
  if(!validScope(s))fail();await clock();
  phase="quiesce";const quiesced=await ports.quiesceAndFence(s);
  if(!target(quiesced,s,s.sourceServiceId,s.sourceGeneration)||!text(quiesced.fenceRef)||!Array.isArray(quiesced.activeWriterIds)||quiesced.activeWriterIds.length)fail();await clock();
  phase="backup";const backup=await ports.readVerifiedBackup(s);
  if(!target(backup,s,s.sourceServiceId,s.sourceGeneration)||backup.backupId!==s.backupId||backup.backupDigest!==s.backupDigest
   ||!anchor(backup.anchor,s)||!isJournalDecimal(backup.capturedEpochMicros)||BigInt(backup.capturedEpochMicros)>await clock())fail();
  phase="external-fence";const fenceChallenge=randomUUID(),fencedProof=checkJournal(await ports.fenceIndependentJournalBeforeRestore(s,backup,fenceChallenge),fenceChallenge);
  if(BigInt(backup.anchor.sequence)>BigInt(fencedProof.sequence))fail();
  const fencedAnchorHash=backup.anchor.sequence==="0"?(fencedProof.entries[0]?.receipt.previousHash??fencedProof.headHash):fencedProof.entries[Number(BigInt(backup.anchor.sequence)-1n)]?.receipt.headHash;
  if(fencedAnchorHash!==backup.anchor.headHash)fail();await clock();
  phase="isolated-sibling";const sibling=await ports.restoreIsolatedSibling(s,backup);
  if(!target(sibling,s,s.siblingServiceId,s.siblingGeneration)||sibling.restoredBackupDigest!==s.backupDigest||sibling.access!=="disabled"||sibling.sends!=="disabled"||sibling.disclosure!=="disabled")fail();await clock();
  phase="independent-head";const proof=await currentJournal(),head:JournalAnchor={journalId:s.journalId,tenantId:s.tenantId,sequence:proof.sequence,headHash:proof.headHash};
  if(BigInt(backup.anchor.sequence)>BigInt(proof.sequence))fail();
  const priorHash=backup.anchor.sequence==="0"?(proof.entries[0]?.receipt.previousHash??proof.headHash):proof.entries[Number(BigInt(backup.anchor.sequence)-1n)]?.receipt.headHash;
  if(priorHash!==backup.anchor.headHash)fail();
  phase="replay";
  const missing=proof.entries.filter(e=>BigInt(e.receipt.sequence)>BigInt(backup.anchor.sequence)).sort((a,b)=>{
   const left=choiceLogicalTimeMicros(a.event.logicalTime),right=choiceLogicalTimeMicros(b.event.logicalTime);if(left===null||right===null)fail();
   return left<right?-1:left>right?1:BigInt(a.receipt.sequence)<BigInt(b.receipt.sequence)?-1:BigInt(a.receipt.sequence)>BigInt(b.receipt.sequence)?1:0;
  });
  for(const entry of missing){const now=await clock(),logical=choiceLogicalTimeMicros(entry.event.logicalTime);if(logical===null||logical>now)fail();
   const result=await ports.replayChoiceTransaction(s,entry.event,entry.receipt);
   if(!target(result,s,s.siblingServiceId,s.siblingGeneration)||result.commandId!==entry.event.commandId||result.eventDigest!==entry.receipt.eventDigest||!["applied","already-applied"].includes(result.outcome))fail();}
  const replayCompleted=await clock();
  phase="pending";const pending=await ports.reconcilePending(s,head);
  if(!target(pending,s,s.siblingServiceId,s.siblingGeneration)||pending.sourceCensus!=="complete"||!hash(pending.sourceCensusDigest)
   ||pending.journalHeadHash!==head.headHash||!Array.isArray(pending.unresolvedCommandIds)||pending.unresolvedCommandIds.length)fail();await clock();
  phase="epochs-deadlines-attempts";const current=await ports.reconcileEpochsDeadlinesAndAttempts(s,head);
  if(!target(current,s,s.siblingServiceId,s.siblingGeneration)||current.journalHeadHash!==head.headHash||!hash(current.epochDigest)||!isJournalDecimal(current.checkedEpochMicros)
   ||BigInt(current.checkedEpochMicros)<replayCompleted||BigInt(current.checkedEpochMicros)>await clock()
   ||![current.unresolvedAttemptIds,current.unsafeQueuedCommandIds,current.staleGrantIds].every(v=>Array.isArray(v)&&v.length===0))fail();
  phase="protection";const protection=await ports.createAndVerifySiblingProtection(s,head);
  if(!target(protection,s,s.siblingServiceId,s.siblingGeneration)||!isJournalUuid(protection.backupId)||protection.backupId===backup.backupId||!hash(protection.backupDigest)
   ||!text(protection.storageAuthorityRef)||!isJournalDecimal(protection.capturedEpochMicros)||BigInt(protection.capturedEpochMicros)<replayCompleted
   ||BigInt(protection.capturedEpochMicros)>await clock()||!sameAnchor(protection.anchor,head))fail();
  // Original stopped-generation fence must still hold after replay/protection.
  phase="final-fence";const fence=await ports.quiesceAndFence(s);
  if(!target(fence,s,s.sourceServiceId,s.sourceGeneration)||fence.fenceRef!==quiesced.fenceRef||fence.activeWriterIds.length)fail();
  phase="operator-checkpoint";
  summaryDigest=journalSha256(journalCanonicalJson({schema:"seats.restore-summary.v1",scope:s,backupDigest:backup.backupDigest,head,
   replayed:missing.map(e=>({commandId:e.event.commandId,eventDigest:e.receipt.eventDigest})),pendingDigest:pending.proofDigest,
   currentnessDigest:current.proofDigest,protectionDigest:protection.proofDigest,fenceDigest:fence.proofDigest}));
  const checkpoint=await ports.obtainCurrentOperatorCheckpoint(s,summaryDigest),now=await clock();
  if(!checkpoint||!target(checkpoint,s,s.siblingServiceId,s.siblingGeneration)||!isJournalUuid(checkpoint.checkpointId)||!isJournalUuid(checkpoint.operatorId)
   ||!text(checkpoint.authorityRevision)||checkpoint.summaryDigest!==summaryDigest||!isJournalDecimal(checkpoint.observedEpochMicros)||!isJournalDecimal(checkpoint.validUntilEpochMicros)
   ||BigInt(checkpoint.observedEpochMicros)>now||BigInt(checkpoint.validUntilEpochMicros)<=now)fail();
  phase="final-head";const final=await currentJournal();if(final.sequence!==head.sequence||final.headHash!==head.headHash||final.headVersion!==proof.headVersion)fail();
  phase="final-currentness";const finalCurrent=await ports.reconcileEpochsDeadlinesAndAttempts(s,head),finalPending=await ports.reconcilePending(s,head);
  if(!target(finalCurrent,s,s.siblingServiceId,s.siblingGeneration)||finalCurrent.journalHeadHash!==head.headHash||finalCurrent.epochDigest!==current.epochDigest
   ||!isJournalDecimal(finalCurrent.checkedEpochMicros)||BigInt(finalCurrent.checkedEpochMicros)<BigInt(current.checkedEpochMicros)||BigInt(finalCurrent.checkedEpochMicros)>await clock()
   ||![finalCurrent.unresolvedAttemptIds,finalCurrent.unsafeQueuedCommandIds,finalCurrent.staleGrantIds].every(v=>Array.isArray(v)&&v.length===0)
   ||!target(finalPending,s,s.siblingServiceId,s.siblingGeneration)||finalPending.sourceCensus!=="complete"||finalPending.sourceCensusDigest!==pending.sourceCensusDigest
   ||finalPending.journalHeadHash!==head.headHash||!Array.isArray(finalPending.unresolvedCommandIds)||finalPending.unresolvedCommandIds.length)fail();
  if(await clock()>=BigInt(checkpoint.validUntilEpochMicros))fail();
  phase="checkpoint-write";const written=await ports.persistOperatorCheckpoint(s,checkpoint);
  if(!target(written,s,s.siblingServiceId,s.siblingGeneration)||written.checkpointId!==checkpoint.checkpointId||written.summaryDigest!==summaryDigest)fail();
  checkpointId=written.checkpointId;
  return Object.freeze({state:"awaiting-separate-authorized-resume",assurance,phase:"checkpointed",resumed:false,holdObserved:true,summaryDigest,checkpointId});
 }catch{
  let holdObserved=false;try{const held=await ports.holdRestore(s,phase);holdObserved=target(held,s,s.siblingServiceId,s.siblingGeneration);}catch{/* ambiguous hold stays explicit */}
  return Object.freeze({state:"held",assurance,phase,resumed:false,holdObserved,summaryDigest,checkpointId});
 }
}
/** Production path requires a privately issued qualified current journal proof.
 * All other port implementations still require independent actual-target review. */
export function restoreIsolated(scope:RestoreScope,ports:RestorePorts):Promise<RestoreResult>{return orchestrate(scope,ports,false);}
/** Explicit scripted source harness only. Its output is labelled and is never
 * product/runtime acceptance or an eligible production restore checkpoint. */
export function exerciseScriptedRestoreProtocol(scope:RestoreScope,ports:RestorePorts):Promise<RestoreResult>{return orchestrate(scope,ports,true);}
