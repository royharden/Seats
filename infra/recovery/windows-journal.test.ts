/** Explicit own-stage synthetic NTFS drill only. No actual keys, DB, restore,
 * production journal or provider. Ordinary runs skip without owned config. */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import path from "node:path";
import {spawnSync} from "node:child_process";
import {createChoiceJournal,readVerifiedJournalReceipt,readVerifiedJournalProof,readChoiceJournalIdentity,type ChoiceEvent,type JournalKeys,type JournalStorage} from "./choice-journal.ts";
import {createLocalJournalStorage,isQualifiedJournalStorage,journalStorageNativeObservations,type LocalJournalStorageOptions} from "./journal-storage.ts";
import {childEnvironment} from "./subprocess-boundary.mjs";
const configPath=process.env.SEATS_RECOVERY_NATIVE_TEST_CONFIG;
const enabled=process.platform==="win32"&&!!configPath;
const id=(n:number)=>`30000000-0000-4000-8000-${String(n).padStart(12,"0")}`;
const binding={serviceId:id(30),serviceGeneration:"1",targetBindingDigest:"a".repeat(64)};
const keys=():JournalKeys=>({encryption:{id:"synthetic-encryption",authorityRef:"synthetic-only",bytes:new Uint8Array(32).fill(19)},
 headAuthentication:{id:"synthetic-authentication",authorityRef:"synthetic-only-independent",bytes:new Uint8Array(32).fill(29)}});
const event=(n:number):ChoiceEvent=>({schema:"seats.choice-journal.v1",journalId:id(1),tenantId:id(2),commandId:id(100+n),subjectId:id(3),contactToken:null,
 kind:"carrier-stop",logicalTime:"2026-10-18T01:00:00.123456Z",references:[]});
interface Config {scratchRoot:string;pythonExecutable:string;powershellExecutable:string}
const observations:unknown[]=[];
async function fixture(){
 assert.ok(configPath);const config=JSON.parse(await fs.readFile(configPath,"utf8")) as Config;assert.ok(path.isAbsolute(config.scratchRoot));
 const base=await fs.mkdtemp(path.join(config.scratchRoot,".synthetic-win-journal-")),root=path.join(base,"journal"),primary=path.join(base,"primary"),backup=path.join(base,"backup");
 await fs.mkdir(root);await fs.mkdir(primary);await fs.mkdir(backup);
 const options:LocalJournalStorageOptions={root,primaryRoots:[primary],backupRoots:[backup],journalId:id(1),tenantId:id(2),generation:"1",mode:"create-new",
  storageAuthorityRef:"explicit isolated synthetic filesystem task",windows:{pythonExecutable:config.pythonExecutable,powershellExecutable:config.powershellExecutable,maximumNamespaceEntries:256}};
 const storage=await createLocalJournalStorage(options),k=keys(),journal=createChoiceJournal({storage,keys:k,binding,maximumProofEvents:64});
 const namespace=path.join(root,`${id(1)}-${id(2)}`);
 observations.push({base,kind:"actual-qualified-storage-construction",native:journalStorageNativeObservations(storage)});
 return{config,base,root,primary,backup,options,storage,keys:k,journal,namespace,record(){observations.push({base,kind:"actual-native-operations",native:journalStorageNativeObservations(storage)});}};
}
test("actual synthetic Windows file/directory barriers, no-replace publication, exclusive writer and private proof",{skip:!enabled},async()=>{
 const h=await fixture();assert.equal(isQualifiedJournalStorage(h.storage),true);assert.equal(h.journal.assurance,"qualified-windows-local");
 await h.journal.initialize();const receipt=await h.journal.append(event(1)),verified=await h.journal.verifyReceipt(receipt,event(1));
 assert.ok(verified);assert.deepEqual(readVerifiedJournalReceipt(verified,event(1)),receipt);assert.equal(readVerifiedJournalReceipt(structuredClone(verified),event(1)),null);
 const challenge=id(90),proof=await h.journal.prove(challenge);assert.equal(readVerifiedJournalProof(proof,{journalId:id(1),tenantId:id(2),generation:"1",challenge}),proof);
 assert.equal(readVerifiedJournalProof(proof,{journalId:id(1),tenantId:id(2),generation:"1",challenge:id(91)}),null);
 assert.equal(readVerifiedJournalProof(structuredClone(proof),{journalId:id(1),tenantId:id(2),generation:"1",challenge}),null);
 const priorHead=await fs.readFile(path.join(h.namespace,"HEAD"));
 await assert.rejects(h.storage.exclusive(lease=>h.storage.compareExchangeHead(lease,"wrong-head-version",new Uint8Array([1]))));
 assert.ok((await fs.readFile(path.join(h.namespace,"HEAD"))).equals(priorHead),"failed CAS preserves committed head");
 const objectFile=path.join(h.namespace,"events",event(1).commandId),original=await fs.readFile(objectFile),changed=Buffer.from(original);changed[changed.length-1]=changed[changed.length-1]!^1;
 await assert.rejects(h.storage.exclusive(lease=>h.storage.createImmutable(lease,event(1).commandId,changed)));
 assert.ok((await fs.readFile(objectFile)).equals(original),"no-replace publication cannot overwrite the committed object");
 await h.storage.exclusive(async()=>{
  const script="import json,sys\np=json.load(sys.stdin)['file']\ntry:\n f=open(p,'xb')\n f.close()\nexcept FileExistsError:\n print('exclusive-rejected')\n sys.exit(0)\nexcept BaseException:\n print('UNKNOWN')\n sys.exit(1)\nprint('UNSAFE')\nsys.exit(2)";
  const args=["-c",script],result=spawnSync(h.config.pythonExecutable,args,{encoding:"utf8",windowsHide:true,timeout:20000,env:childEnvironment(),input:JSON.stringify({file:path.join(h.namespace,"WRITER.lock")})});
  observations.push({kind:"actual-independent-exclusive-create",pid:result.pid,argv:[h.config.pythonExecutable,...args],status:result.status,stdout:result.stdout.trim()});
  assert.equal(result.status,0);assert.equal(result.stdout.trim(),"exclusive-rejected");
 });
 const concurrent=await Promise.allSettled([h.journal.append(event(2)),h.journal.append(event(2))]);assert.ok(concurrent.some(r=>r.status==="fulfilled"));
 const duplicate=await h.journal.append(event(2));assert.equal(duplicate.sequence,"2");assert.equal((await h.journal.prove()).entries.length,2);
 const reopened=await createLocalJournalStorage({...h.options,mode:"open-existing"}),reader=createChoiceJournal({storage:reopened,keys:h.keys,binding,maximumProofEvents:64});
 assert.equal((await reader.prove()).sequence,"2");
 const raw=await fs.readFile(objectFile,"utf8");assert.ok(!raw.includes(event(1).subjectId!));assert.ok(!raw.includes(event(1).logicalTime));assert.ok(!raw.includes("carrier-stop"));
 h.record();observations.push({base:h.base,kind:"actual-reopen",native:journalStorageNativeObservations(reopened)});
});

test("actual Windows encrypted pending reservation survives simulated lost event/head ACK and reconciles exact body",{skip:!enabled},async()=>{
 const h=await fixture();await h.journal.initialize();let eventFault=true;
 const eventPort:JournalStorage={...h.storage,async createImmutable(lease,command,bytes){const value=await h.storage.createImmutable(lease,command,bytes);if(eventFault){eventFault=false;throw Error("scripted lost ACK after real file+directory barriers");}return value;}};
 const interrupted=createChoiceJournal({storage:eventPort,keys:h.keys,binding,maximumProofEvents:64});assert.equal(interrupted.assurance,"unqualified-port");
 await assert.rejects(interrupted.append(event(1)));await assert.rejects(h.journal.prove());await assert.rejects(h.journal.append(event(2)));
 const identity=readChoiceJournalIdentity(h.journal);assert.deepEqual(identity,{journalId:id(1),tenantId:id(2),generation:"1",binding,assurance:"qualified-windows-local"});
 assert.equal(readChoiceJournalIdentity({...h.journal}),null);assert.equal(readChoiceJournalIdentity(interrupted)?.assurance,"unqualified-port");
 const foreign=createChoiceJournal({storage:h.storage,keys:h.keys,binding:{...binding,targetBindingDigest:"b".repeat(64)},maximumProofEvents:64});
 assert.notDeepEqual(readChoiceJournalIdentity(foreign)?.binding,identity!.binding);await assert.rejects(foreign.append(event(1)));
 const file=path.join(h.namespace,"events",event(1).commandId),before=await fs.readFile(file),reconciled=await h.journal.append(event(1));
 assert.equal(reconciled.sequence,"1");assert.ok((await fs.readFile(file)).equals(before));assert.ok(await h.journal.verifyReceipt(reconciled,event(1)));
 let headFault=true;const headPort:JournalStorage={...h.storage,async compareExchangeHead(lease,version,bytes){const result=await h.storage.compareExchangeHead(lease,version,bytes);
  const parsed=JSON.parse(Buffer.from(bytes).toString("utf8"));if(headFault&&parsed.payload.pending===null){headFault=false;throw Error("scripted lost ACK after real head CAS barriers");}return result;}};
 await assert.rejects(createChoiceJournal({storage:headPort,keys:h.keys,binding,maximumProofEvents:64}).append(event(2)));
 assert.equal((await h.journal.append(event(2))).sequence,"2");assert.equal((await h.journal.prove()).entries.length,2);h.record();
});

test("actual Windows shared external service fence rejects old and future configured instances before restore",{skip:!enabled},async()=>{
 const h=await fixture();await h.journal.initialize();await h.journal.append(event(1));const p=await h.journal.prove();
 const expectedHead={schema:"seats.choice-journal-head.v1" as const,journalId:p.journalId,tenantId:p.tenantId,journalGeneration:p.generation,sequence:p.sequence,headHash:p.headHash,headVersion:p.headVersion,...p.binding};
 const next={serviceId:id(31),serviceGeneration:"2",targetBindingDigest:"b".repeat(64)};await h.journal.fenceForRestore({expectedHead,nextBinding:next});
 await assert.rejects(h.journal.prove());await assert.rejects(h.journal.append(event(2)));
 assert.equal(readChoiceJournalIdentity(h.journal)?.binding.serviceGeneration,"1","identity data never claims current external head permission");
 const active=createChoiceJournal({storage:h.storage,keys:h.keys,binding:next,maximumProofEvents:64}),proof=await active.prove(id(92));assert.deepEqual(proof.binding,next);
 const future=createChoiceJournal({storage:h.storage,keys:h.keys,binding:{...next,serviceGeneration:"3"},maximumProofEvents:64});await assert.rejects(future.prove());
 const bad=keys();bad.encryption.bytes.fill(3);await assert.rejects(createChoiceJournal({storage:h.storage,keys:bad,binding:next,maximumProofEvents:64}).prove());
 const header=path.join(h.namespace,"HEAD");await fs.writeFile(header,"corrupt synthetic header");await assert.rejects(active.prove());h.record();
});

test("actual Windows independent-root and native-boundary failure checks never qualify missing/overlapping storage",{skip:!enabled},async()=>{
 const h=await fixture();await assert.rejects(createLocalJournalStorage({...h.options,root:h.primary,mode:"create-new"}));
 await assert.rejects(createLocalJournalStorage({...h.options,root:h.backup,mode:"create-new"}));
 const badRoot=path.join(h.base,"bad-native");await fs.mkdir(badRoot);
 await assert.rejects(createLocalJournalStorage({...h.options,root:badRoot,windows:{...h.options.windows!,powershellExecutable:h.config.pythonExecutable}}));
 assert.equal(await fs.stat(path.join(badRoot,`${id(1)}-${id(2)}`)).then(()=>true,()=>false),false);h.record();
});

test("actual Windows journal generation equality fences both stale and future storage profiles",{skip:!enabled},async()=>{
 const h=await fixture();await h.journal.initialize();await h.journal.append(event(1));
 await fs.writeFile(path.join(h.namespace,"GENERATION"),"2");await assert.rejects(h.journal.prove());
 await assert.rejects(createLocalJournalStorage({...h.options,mode:"open-existing",generation:"3"}));
 await assert.rejects(createLocalJournalStorage({...h.options,mode:"open-existing",generation:"1"}));h.record();
});

test.after(async()=>{if(enabled&&configPath){const config=JSON.parse(await fs.readFile(configPath,"utf8")) as Config;
 await fs.writeFile(path.join(config.scratchRoot,"native-observations.json"),JSON.stringify({scope:"actual synthetic own-stage filesystem only; no power loss/cloud/DB/credentials",observations},null,2)+"\n");}});
