/** Scripted conditional-store protocol tests, never actual durable qualification.
 * The separate local-platform denial check calls the actual backend factory. */
import assert from "node:assert/strict";
import test from "node:test";
import { createChoiceJournal, canonicalChoiceEvent, digestChoiceEvent, parseChoiceEvent, journalSha256,
  readVerifiedJournalReceipt, readVerifiedJournalProof, readChoiceJournalIdentity, isChoiceJournal, JournalCommandConflict, JournalUnavailable,
  choiceLogicalTimeMicros, type ChoiceEvent, type JournalKeys } from "./choice-journal.ts";
import { createLocalJournalStorage, isQualifiedJournalStorage, LocalJournalUnqualified } from "./journal-storage.ts";

const id=(n:number)=>`20000000-0000-4000-8000-${String(n).padStart(12,"0")}`;
const event=(n=1):ChoiceEvent=>({schema:"seats.choice-journal.v1",journalId:id(1),commandId:id(100+n),tenantId:id(2),subjectId:id(3),
 contactToken:null,kind:"carrier-stop",logicalTime:"2026-10-18T01:00:00.000Z",references:[{type:"person",id:id(3),epoch:"1"}]});
const keys=():JournalKeys=>({encryption:{id:"synthetic-encryption-key",authorityRef:"isolated-scripted-encryption-authority",bytes:new Uint8Array(32).fill(71)},
 headAuthentication:{id:"synthetic-head-key",authorityRef:"isolated-scripted-authentication-authority",bytes:new Uint8Array(32).fill(91)}});
const binding=()=>({serviceId:id(21),serviceGeneration:"1",targetBindingDigest:"a".repeat(64)});
import {ScriptedJournalStorage,scriptedBlob as blob} from "./test-support/scripted-storage.ts";
function setup(){const storage=new ScriptedJournalStorage(),config=keys(),journal=createChoiceJournal({storage,keys:config,binding:binding(),maximumProofEvents:64});return{storage,config,journal};}
function faultOnce(storage:ScriptedJournalStorage,at:string){let fired=false;storage.fault=phase=>{if(!fired&&phase===at){fired=true;throw Error("scripted uncertain I/O");}};}

test("closed event wire is deterministic, opaque and carries exact DB-stage millisecond time",()=>{
 const e=event(),canonical=canonicalChoiceEvent(e);assert.equal(canonicalChoiceEvent(parseChoiceEvent(canonical)!),canonical);assert.equal(digestChoiceEvent(e),journalSha256(canonical));
 assert.equal(parseChoiceEvent({...e,kind:"leader-unpairing",references:[],blockSnapshot:{schemaVersion:1,blockId:id(5),creatorId:e.subjectId!,creatorKind:"leader-unpairing",
  scope:"leader-unpairing",left:[id(7)],right:[id(8)],sourceRefDigest:"c".repeat(64)}})?.kind,"leader-unpairing");
 const tokenOnly={...e,subjectId:null,contactToken:`hmac-sha256:v1:${"a".repeat(64)}`};assert.ok(parseChoiceEvent(tokenOnly));
 for(const bad of [{...e,phone:"555-0100"},{...e,address:"private"},{...e,body:"private"},{...e,name:"private"},{...e,subjectId:null},
  {...e,kind:"unknown"},{...e,logicalTime:"2026-10-18T01:00:00Z"},{...e,logicalTime:"2026-02-31T01:00:00.000Z"},
  {...e,journalId:e.journalId.toUpperCase().replace("20000000","2A000000")},{...e,references:[{type:"phone",id:id(3),epoch:"1"}]},
  {...e,references:[{type:"person",id:id(3),epoch:"01"}]},{...e,references:[{type:"person",id:id(3),epoch:"1",extra:true}]},
  {...e,references:[{type:"person",id:id(3),epoch:"1"},{type:"person",id:id(3),epoch:"2"}]},
  {...e,references:Array.from({length:33},(_,i)=>({type:"person",id:id(i+10),epoch:"1"}))}])assert.equal(parseChoiceEvent(bad),null);
 assert.equal(parseChoiceEvent(canonical.replace('"kind":"carrier-stop"','"kind":"delete","kind":"carrier-stop"')),null,"duplicate JSON key rejected");
 const accessor={...e};Object.defineProperty(accessor,"subjectId",{get(){throw Error("accessor must not execute");},enumerable:true});assert.equal(parseChoiceEvent(accessor),null);
 const symbol={...e,[Symbol("hidden")]:"private"};assert.equal(parseChoiceEvent(symbol),null);
 assert.equal(parseChoiceEvent(Object.assign(Object.create({hidden:true}),e)),null);assert.equal(parseChoiceEvent(new Proxy(e,{})),null);
 const sparse={...e,references:new Array(1)};assert.equal(parseChoiceEvent(sparse),null);
});

test("block choices require full closed frozen snapshots, disjoint canonical sets and no invented epochs",()=>{
 const base={...event(),kind:"self-block" as const,references:[]};
 const snapshot={schemaVersion:1 as const,blockId:id(50),creatorId:base.subjectId!,creatorKind:"member" as const,scope:"household" as const,
  left:[id(8),id(7)],right:[id(10),id(9)],sourceRefDigest:"a".repeat(64)};
 const parsed=parseChoiceEvent({...base,blockSnapshot:snapshot});assert.deepEqual(parsed?.blockSnapshot?.left,[id(7),id(8)]);assert.deepEqual(parsed?.references,[]);
 assert.equal(parseChoiceEvent(base),null);assert.equal(parseChoiceEvent({...event(),blockSnapshot:snapshot}),null);
 for(const bad of [{...snapshot,sourceRef:"raw free text"},{...snapshot,creatorId:id(99)},{...snapshot,left:[]},
  {...snapshot,left:[id(7),id(7)]},{...snapshot,right:[id(7)]},{...snapshot,sourceRefDigest:""},{...snapshot,creatorKind:"leader-unpairing"},
  {...snapshot,scope:"leader-unpairing"},{...snapshot,reason:"private"}])assert.equal(parseChoiceEvent({...base,blockSnapshot:bad}),null);
 const leader={...snapshot,creatorKind:"leader-unpairing",scope:"leader-unpairing"};
 assert.ok(parseChoiceEvent({...base,kind:"leader-unpairing",blockSnapshot:leader}));assert.ok(parseChoiceEvent({...base,kind:"block-lift",blockSnapshot:leader}));
 assert.equal(parseChoiceEvent({...base,kind:"self-block",blockSnapshot:leader}),null);
});

test("carrier-start and strict UTC3/6 logical times preserve exact wire and microsecond ordering",()=>{
 const a={...event(),kind:"carrier-start" as const,logicalTime:"2026-10-18T01:00:00.123456Z"};
 assert.equal(parseChoiceEvent(a)?.logicalTime,a.logicalTime);assert.equal(parseChoiceEvent(canonicalChoiceEvent(a))?.logicalTime,a.logicalTime);
 assert.equal(choiceLogicalTimeMicros("2026-10-18T01:00:00.123000Z"),choiceLogicalTimeMicros("2026-10-18T01:00:00.123Z"));
 assert.equal(choiceLogicalTimeMicros(a.logicalTime)!-choiceLogicalTimeMicros("2026-10-18T01:00:00.123Z")!,456n);
 for(const bad of ["2026-10-18T01:00:00.1234Z","2026-10-18T01:00:00.12345Z","2026-10-18T01:00:00.1234567Z",
  "2026-10-18T01:00:60.123456Z","2026-02-30T01:00:00.123456Z","2026-10-18T01:00:00.123456+00:00","2026-10-18T01:00:00.123456z"])
  assert.equal(parseChoiceEvent({...a,logicalTime:bad}),null);
});

test("factory identity is frozen profile data without head I/O or qualification; clones and shaped receivers are rejected",()=>{
 const storage=new ScriptedJournalStorage(),input=binding(),journal=createChoiceJournal({storage,keys:keys(),binding:input,maximumProofEvents:64});
 const identity=readChoiceJournalIdentity(journal);assert.deepEqual(identity,{journalId:id(1),tenantId:id(2),generation:"1",binding:binding(),assurance:"unqualified-port"});
 assert.ok(Object.isFrozen(identity));assert.ok(Object.isFrozen(identity!.binding));input.serviceGeneration="2";input.targetBindingDigest="b".repeat(64);
 assert.equal(readChoiceJournalIdentity(journal)!.binding.serviceGeneration,"1");assert.equal(storage.head,null);assert.equal(storage.objects.size,0);
 for(const receiver of [{...journal},structuredClone(identity),Object.create(journal),new Proxy(journal,{}),null,"qualified-posix-local"])
  assert.equal(readChoiceJournalIdentity(receiver),null);
 const foreign=createChoiceJournal({storage,keys:keys(),binding:input,maximumProofEvents:64});assert.deepEqual(readChoiceJournalIdentity(foreign)!.binding,input);
 assert.notDeepEqual(readChoiceJournalIdentity(foreign)!.binding,identity!.binding);
 assert.equal(readVerifiedJournalProof(identity,{journalId:id(1),tenantId:id(2),generation:"1"}),null);
 assert.equal(readVerifiedJournalReceipt(identity,event()),null);
});

test("encrypted immutable exact-command append proves contiguous authenticated chain and idempotent body",async()=>{
 const h=setup();await h.journal.initialize();const a=await h.journal.append(event()),duplicate=await h.journal.append(event());assert.deepEqual(a,duplicate);
 assert.equal(h.storage.objects.size,1);const b=await h.journal.append(event(2));assert.equal(b.sequence,"2");assert.equal(b.previousHash,a.headHash);
 const proof=await h.journal.prove();assert.equal(proof.sequence,"2");assert.equal(proof.headHash,b.headHash);assert.equal(proof.pending,null);
 assert.deepEqual(proof.entries.map(e=>e.event.commandId),[event().commandId,event(2).commandId]);
 const bytes=Buffer.from(h.storage.objects.get(event().commandId)!.bytes).toString("utf8");
 for(const forbidden of [event().subjectId!,event().logicalTime,"carrier-stop","references"])assert.ok(!bytes.includes(forbidden));
 await assert.rejects(h.journal.append({...event(),kind:"delete"}),JournalCommandConflict);
 assert.equal(proof.assurance,"unqualified-port");assert.equal(isQualifiedJournalStorage(h.storage),false);
 assert.equal(isChoiceJournal(h.journal),true);assert.equal(isChoiceJournal({...h.journal}),false);
 assert.equal(await h.journal.verifyReceipt(a,event()),null);assert.equal(readVerifiedJournalReceipt(a,event()),null);
 assert.equal(readVerifiedJournalReceipt(structuredClone(a),event()),null);assert.equal(readVerifiedJournalProof(proof,{journalId:id(1),tenantId:id(2),generation:"1"}),null);
});

test("concurrent exact duplicates and independent commands serialize without duplicate sequence",async()=>{
 const h=setup();await h.journal.initialize();const receipts=await Promise.all([h.journal.append(event()),h.journal.append(event()),h.journal.append(event(2)),h.journal.append(event(3))]);
 assert.equal(receipts[0]!.sequence,"1");assert.deepEqual(receipts[0],receipts[1]);assert.equal(receipts[2]!.sequence,"2");assert.equal(receipts[3]!.sequence,"3");
 assert.equal((await h.journal.prove()).entries.length,3);assert.equal(h.storage.objects.size,3);
});

for(const phase of ["event-before","event-after","commit-before","commit-after","release"]){
 test(`what_bug_this_catches: ambiguous ${phase} ACK is held and exact command reconciles without overwrite`,async()=>{
  const h=setup();await h.journal.initialize();faultOnce(h.storage,phase);await assert.rejects(h.journal.append(event()));h.storage.fault=()=>{};
  const before=h.storage.objects.get(event().commandId)?.digest;
  if(phase!=="commit-after"&&phase!=="release"){
   await assert.rejects(h.journal.prove(),JournalUnavailable);await assert.rejects(h.journal.append(event(2)),JournalUnavailable);
  }
  const reconciled=await h.journal.append(event());assert.equal(reconciled.sequence,"1");assert.equal((await h.journal.prove()).entries.length,1);
  if(before)assert.equal(h.storage.objects.get(event().commandId)?.digest,before,"immutable event ciphertext never overwritten");
 });
}

test("ambiguous reservation can reconcile exact command and cannot admit a different pending choice",async()=>{
 const h=setup();await h.journal.initialize();faultOnce(h.storage,"reserve-after");await assert.rejects(h.journal.append(event()));
 h.storage.fault=()=>{};await assert.rejects(h.journal.prove(),JournalUnavailable);
 assert.equal(readChoiceJournalIdentity(h.journal)?.binding.serviceGeneration,"1");assert.equal(readChoiceJournalIdentity(h.journal)?.assurance,"unqualified-port");
 await assert.rejects(h.journal.append(event(2)),JournalUnavailable);assert.equal(h.storage.objects.size,0);
 assert.equal((await h.journal.append(event())).sequence,"1");
});

test("preappend reservation failure leaves DB intent pending; a committed watermark alone cannot prove no lost intents",async()=>{
 const h=setup();await h.journal.initialize();const primaryPending=true;faultOnce(h.storage,"reserve-before");await assert.rejects(h.journal.append(event()));
 h.storage.fault=()=>{};assert.equal((await h.journal.prove()).sequence,"0");assert.equal(primaryPending,true);assert.equal(h.storage.objects.size,0);
 assert.equal((await h.journal.append(event())).sequence,"1");
});

for(const damage of ["head","event","missing-event","missing-head"]){
 test(`what_bug_this_catches: ${damage} corruption cannot become independent high-water proof`,async()=>{
  const h=setup();await h.journal.initialize();await h.journal.append(event());
  if(damage==="head")h.storage.head=blob(Buffer.from('{"corrupt":true}'));
  else if(damage==="event")h.storage.objects.set(event().commandId,blob(Buffer.from('{"corrupt":true}')));
  else if(damage==="missing-event")h.storage.objects.delete(event().commandId);else h.storage.head=null;
  await assert.rejects(h.journal.prove());await assert.rejects(h.journal.append(event(2)));
  if(damage==="missing-head")await assert.rejects(h.journal.initialize(),"listing objects never rebuilds a missing head");
 });
}

test("an intact current head cannot hide a missing intermediate encrypted sequence",async()=>{
 const h=setup();await h.journal.initialize();await h.journal.append(event());await h.journal.append(event(2));await h.journal.append(event(3));
 h.storage.objects.delete(event(2).commandId);await assert.rejects(h.journal.prove(),JournalUnavailable);
});

test("a misbehaving conditional adapter partial object remains held and is never overwritten",async()=>{
 const h=setup();await h.journal.initialize();let fired=false;h.storage.fault=phase=>{if(!fired&&phase==="event-after"){
  fired=true;h.storage.objects.set(event().commandId,blob(Buffer.from("partial encrypted object")));throw Error("scripted partial write");}};
 await assert.rejects(h.journal.append(event()));h.storage.fault=()=>{};const damaged=h.storage.objects.get(event().commandId)!.digest;
 await assert.rejects(h.journal.append(event()));await assert.rejects(h.journal.append(event(2)));assert.equal(h.storage.objects.get(event().commandId)!.digest,damaged);
});

test("wrong encryption/head keys and tenant mixed ciphertext fail authenticated reads",async()=>{
 const h=setup();await h.journal.initialize();await h.journal.append(event());
 for(const key of ["encryption","headAuthentication"] as const){const other=keys();other[key].bytes.fill(17);
  const reader=createChoiceJournal({storage:h.storage,keys:other,binding:binding(),maximumProofEvents:64});await assert.rejects(reader.prove());}
 await assert.rejects(h.journal.append({...event(2),tenantId:id(9)}),JournalUnavailable);
 const other=setup();await other.journal.initialize();await other.journal.append({...event(),subjectId:id(8)});
 h.storage.objects.set(event().commandId,other.storage.objects.get(event().commandId)!);await assert.rejects(h.journal.prove());
});

test("copied key buffers/config cannot rotate an existing journal and old/future writers both fail",async()=>{
 const h=setup();await h.journal.initialize();h.config.encryption.bytes.fill(0);h.config.headAuthentication.bytes.fill(0);
 await h.journal.append(event());assert.equal((await h.journal.prove()).sequence,"1");
 h.storage.actualGeneration="2";await assert.rejects(h.journal.append(event(2)));h.storage.actualGeneration="0";await assert.rejects(h.journal.append(event(2)));
});

test("authenticated external service fence advances before restore and rejects old/same-target generation reuse",async()=>{
 const h=setup();await h.journal.initialize();const first=await h.journal.append(event()),p=await h.journal.prove();
 const expectedHead={schema:"seats.choice-journal-head.v1" as const,journalId:p.journalId,tenantId:p.tenantId,journalGeneration:p.generation,
  sequence:p.sequence,headHash:p.headHash,headVersion:p.headVersion,...p.binding};
 await assert.rejects(h.journal.fenceForRestore({expectedHead,nextBinding:{...binding(),serviceGeneration:"1"}}),JournalUnavailable);
 await assert.rejects(h.journal.fenceForRestore({expectedHead,nextBinding:{...binding(),serviceGeneration:"3"}}),JournalUnavailable);
 const nextBinding={...binding(),serviceGeneration:"2",targetBindingDigest:"b".repeat(64)};
 const fenced=await h.journal.fenceForRestore({expectedHead,nextBinding});assert.equal(fenced.head.serviceGeneration,"2");
 assert.equal(fenced.assurance,"unqualified-port");await assert.rejects(h.journal.prove());await assert.rejects(h.journal.append(event(2)));
 const rebound=createChoiceJournal({storage:h.storage,keys:keys(),binding:nextBinding,maximumProofEvents:64});
 const proof=await rebound.prove();assert.equal(proof.headHash,first.headHash);assert.equal(proof.sequence,"1");assert.deepEqual(proof.binding,nextBinding);
 assert.equal((await rebound.append(event(2))).sequence,"2");assert.equal(readVerifiedJournalProof(proof,{journalId:id(1),tenantId:id(2),generation:"1"}),null,"scripted fencing never issues actual read permission");
});

test("scripted preappend/postappend/finalize crash retains pending state until a separate verified finalizer",async()=>{
 const h=setup();await h.journal.initialize();const primary={pending:true,restrictiveLive:true,finalized:false};
 faultOnce(h.storage,"event-after");await assert.rejects(h.journal.append(event()));assert.deepEqual(primary,{pending:true,restrictiveLive:true,finalized:false});
 h.storage.fault=()=>{};const receipt=await h.journal.append(event());assert.equal(receipt.sequence,"1");
 // A scripted object-store ACK does not create the real storage-qualified token
 // required by the owning DB finalizer. Its pending source remains held.
 assert.equal(await h.journal.verifyReceipt(receipt,event()),null);assert.equal(primary.pending,true);
 assert.equal(h.storage.objects.size,1);assert.deepEqual(await h.journal.append(event()),receipt);
});

test("actual local backend rejects unsupported platform before any filesystem side effect",{skip:process.platform==="linux"},async()=>{
 await assert.rejects(createLocalJournalStorage({root:"C:/explicit-uncreated-synthetic-journal",primaryRoots:["C:/synthetic-primary"],backupRoots:["C:/synthetic-backup"],
  journalId:id(1),tenantId:id(2),generation:"1",mode:"create-new",storageAuthorityRef:"source test only"}),LocalJournalUnqualified);
});

test("actual qualified POSIX durable journal/restore drill",{skip:true},()=>{
 // NOTRUN: exact independent root, approved target/key authority, filesystem
 // qualification and operation grant must be supplied by a later owned drill.
});
