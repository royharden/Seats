/** Independently stored choice journal protocol. No DB transaction, raw phone,
 * default key, provider, retention deletion or automatic restore/resume.
 * An injected object-store port is UNQUALIFIED. Only an actual qualified storage
 * implementation can issue a realm-bound verified receipt for DB finalization. */
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { types } from "node:util";
import { isQualifiedJournalStorage,journalStorageAssurance } from "./journal-storage.ts";
import { databaseTimestampMicros } from "../../packages/shared/src/database-clock.ts";

export const CHOICE_KINDS = ["carrier-stop","carrier-start","app-revoke","self-block","leader-unpairing","guardian-removal","contact-revoke","delete","authority-revoke",
  "consent-grant","block-lift","guardian-grant","merge","authority-grant"] as const;
export type ChoiceKind = typeof CHOICE_KINDS[number];
export interface ChoiceReference { readonly type: "person"|"membership"|"guardian"|"contact"|"assignment"|"session"|"delegation"|"identity"|"merge"|"block"|"block-left"|"block-right"; readonly id: string; readonly epoch: string }
export interface ChoiceBlockSnapshot {
 readonly schemaVersion:1;readonly blockId:string;readonly creatorId:string;readonly creatorKind:"member"|"teen"|"assisted"|"leader-unpairing";
 readonly scope:"person"|"household"|"leader-unpairing";readonly left:readonly string[];readonly right:readonly string[];readonly sourceRefDigest:string;
}
export interface ChoiceEvent {
 readonly schema: "seats.choice-journal.v1"; readonly journalId: string; readonly commandId: string; readonly tenantId: string;
 readonly subjectId: string|null; readonly contactToken: string|null; readonly kind: ChoiceKind; readonly logicalTime: string;
 readonly references: readonly ChoiceReference[];
 readonly blockSnapshot?:ChoiceBlockSnapshot;
}
export interface JournalReceipt {
 readonly schema: "seats.choice-journal-receipt.v1"; readonly journalId: string; readonly tenantId: string; readonly commandId: string;
 readonly eventDigest: string; readonly sequence: string; readonly previousHash: string; readonly headHash: string;
 readonly objectVersion: string; readonly objectDigest: string;
}
declare const verifiedReceiptBrand: unique symbol;
export interface VerifiedJournalReceipt extends JournalReceipt { readonly [verifiedReceiptBrand]: true }
const verifiedReceipts = new WeakMap<object,{receipt:JournalReceipt;eventDigest:string}>();
export interface ChoiceJournalIdentity {
 readonly journalId:string;readonly tenantId:string;readonly generation:string;
 readonly binding:Readonly<JournalServiceBinding>;readonly assurance:JournalProof["assurance"];
}
const journalInstances=new WeakMap<object,Readonly<ChoiceJournalIdentity>>();
export type ChoiceJournal=ReturnType<typeof createChoiceJournal>;
/** Factory provenance only; assurance and verified receipt checks remain separate. */
export function isChoiceJournal(value:unknown):value is ChoiceJournal{return !!value&&typeof value==="object"&&journalInstances.has(value);}
/** Frozen factory configuration/provenance DATA only. No I/O, current-head,
 * receipt, disclosure or finalize permission. Callers reject unqualified-port. */
export function readChoiceJournalIdentity(value:unknown):Readonly<ChoiceJournalIdentity>|null{
 return value&&typeof value==="object"?journalInstances.get(value)??null:null;
}
export interface StoredJournalBlob { readonly bytes: Uint8Array; readonly version: string; readonly digest: string }
declare const leaseBrand: unique symbol;
export interface JournalLease { readonly [leaseBrand]: true }
/** Conditional immutable-object + serialized CAS contract. A provider adapter
 * needs its own real qualification implementation; this interface proves none.
 * Ambiguous operations MUST throw. No retry, overwrite or inferred ACK. */
export interface JournalStorage {
 readonly journalId: string; readonly tenantId: string; readonly generation: string;
 exclusive<T>(work:(lease:JournalLease)=>Promise<T>):Promise<T>;
 readHead(lease:JournalLease):Promise<StoredJournalBlob|null>;
 initializeHead(lease:JournalLease,bytes:Uint8Array):Promise<StoredJournalBlob>;
 compareExchangeHead(lease:JournalLease,expectedVersion:string,bytes:Uint8Array):Promise<StoredJournalBlob>;
 readImmutable(lease:JournalLease,commandId:string):Promise<StoredJournalBlob|null>;
 createImmutable(lease:JournalLease,commandId:string,bytes:Uint8Array):Promise<StoredJournalBlob>;
}
export interface JournalKey { readonly id:string; readonly authorityRef:string; readonly bytes:Uint8Array }
export interface JournalKeys { readonly encryption:JournalKey; readonly headAuthentication:JournalKey }
export interface JournalServiceBinding {readonly serviceId:string;readonly serviceGeneration:string;readonly targetBindingDigest:string}
export interface ChoiceJournalOptions { readonly storage:JournalStorage; readonly keys:JournalKeys; readonly binding:JournalServiceBinding; readonly maximumProofEvents:number }
export interface JournalHeadData extends JournalServiceBinding {
 readonly schema:"seats.choice-journal-head.v1";readonly journalId:string;readonly tenantId:string;readonly journalGeneration:string;
 readonly sequence:string;readonly headHash:string;readonly headVersion:string;
}
export interface JournalProof {
 readonly schema:"seats.choice-journal-proof.v1"; readonly journalId:string; readonly tenantId:string; readonly generation:string;
 readonly assurance:"qualified-posix-local"|"qualified-windows-local"|"unqualified-port"; readonly sequence:string; readonly headHash:string; readonly headVersion:string;
 readonly pending:Readonly<PendingHead>|null;
 readonly binding:Readonly<JournalServiceBinding>;
 readonly entries:readonly {readonly event:ChoiceEvent;readonly receipt:JournalReceipt}[];
}
const verifiedProofs=new WeakMap<object,{proof:JournalProof;challenge:string|undefined}>();
export function readVerifiedJournalProof(value:unknown,expected:{journalId:string;tenantId:string;generation:string;challenge?:string}):JournalProof|null{
 if(!value||typeof value!=="object")return null;const p=verifiedProofs.get(value);
 return p&&p.proof.journalId===expected.journalId&&p.proof.tenantId===expected.tenantId&&p.proof.generation===expected.generation
  &&(expected.challenge===undefined||p.challenge===expected.challenge)?p.proof:null;
}
export class JournalUnavailable extends Error { constructor(readonly phase:string="validation"){super("Choice journal unavailable; reconciliation required.");this.name="JournalUnavailable";} }
export class JournalCommandConflict extends JournalUnavailable { constructor(){super("command-conflict");this.name="JournalCommandConflict";} }
export class JournalUncertain extends JournalUnavailable { constructor(phase:string){super(phase);this.name="JournalUncertain";} }
function fail(phase="validation"):never {throw new JournalUnavailable(phase);}
export const isJournalUuid=(v:unknown):v is string=>typeof v==="string"&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
export const isJournalDecimal=(v:unknown):v is string=>typeof v==="string"&&/^[1-9]\d*$/.test(v);
/** Strict closed wire permits exactly UTC millisecond or microsecond fractions.
 * Preserve the original string; canonical shared clock arithmetic never rounds. */
export function choiceLogicalTimeMicros(v:unknown):bigint|null{
 if(typeof v!=="string"||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.(?:\d{3}|\d{6})Z$/.test(v))return null;
 return databaseTimestampMicros(v);
}
export const isJournalInstant=(v:unknown):v is string=>choiceLogicalTimeMicros(v)!==null;
const hash=(v:unknown):v is string=>typeof v==="string"&&/^[0-9a-f]{64}$/.test(v);
const text=(v:unknown):v is string=>typeof v==="string"&&v.length>0&&v.length<=512;
const referenceTypes=["person","membership","guardian","contact","assignment","session","delegation","identity","merge","block","block-left","block-right"];
export function closedJournalObject(v:unknown,keys:readonly string[]):v is Record<string,unknown>{
 if(!v||typeof v!=="object"||Array.isArray(v)||types.isProxy(v)||Object.getPrototypeOf(v)!==Object.prototype)return false;
 const own=Reflect.ownKeys(v);if(own.length!==keys.length||own.some(k=>typeof k!=="string"||!keys.includes(k)))return false;
 return own.every(k=>{const d=Object.getOwnPropertyDescriptor(v,k);return !!d&&Object.hasOwn(d,"value")&&d.enumerable;});
}
function closedArray(v:unknown,max:number):v is unknown[]{
 if(!Array.isArray(v)||types.isProxy(v)||Object.getPrototypeOf(v)!==Array.prototype||v.length>max)return false;
 const keys=Reflect.ownKeys(v);if(keys.length!==v.length+1)return false;
 for(let i=0;i<v.length;i++){const d=Object.getOwnPropertyDescriptor(v,String(i));if(!d||!Object.hasOwn(d,"value")||!d.enumerable)return false;}
 return true;
}
/** Canonical JSON has lexicographically ordered object keys; array order is
 * retained. Inputs reaching this helper are already closed JSON data. */
export function journalCanonicalJson(v:unknown):string {
 if(v===null||typeof v!=="object"){const result=JSON.stringify(v);if(result===undefined)fail();return result;}
 if(Array.isArray(v))return `[${v.map(journalCanonicalJson).join(",")}]`;
 return `{${Object.keys(v).sort().map(k=>`${JSON.stringify(k)}:${journalCanonicalJson((v as Record<string,unknown>)[k])}`).join(",")}}`;
}
export const journalSha256=(bytes:string|Uint8Array):string=>createHash("sha256").update(bytes).digest("hex");
export function parseChoiceEvent(value:unknown):ChoiceEvent|null {
 try{
  let original:string|undefined;if(typeof value==="string"){original=value;value=JSON.parse(value);}
  const baseKeys=["schema","journalId","commandId","tenantId","subjectId","contactToken","kind","logicalTime","references"];
  if(!(closedJournalObject(value,baseKeys)||closedJournalObject(value,[...baseKeys,"blockSnapshot"]))
   ||value.schema!=="seats.choice-journal.v1"||![value.journalId,value.commandId,value.tenantId].every(isJournalUuid)
   ||(value.subjectId!==null&&!isJournalUuid(value.subjectId))||(value.contactToken!==null&&(typeof value.contactToken!=="string"||!/^hmac-sha256:v1:[0-9a-f]{64}$/.test(value.contactToken)))
   ||(value.subjectId===null&&value.contactToken===null)||!CHOICE_KINDS.includes(value.kind as ChoiceKind)||!isJournalInstant(value.logicalTime)||!closedArray(value.references,32))return null;
  const refs:ChoiceReference[]=[],seen=new Set<string>();
  for(const ref of value.references){if(!closedJournalObject(ref,["type","id","epoch"])||!referenceTypes.includes(ref.type as string)||!isJournalUuid(ref.id)||!isJournalDecimal(ref.epoch))return null;
   const key=`${ref.type}:${ref.id}`;if(seen.has(key))return null;seen.add(key);refs.push(Object.freeze({type:ref.type as ChoiceReference["type"],id:ref.id,epoch:ref.epoch}));}
  const left=new Set(refs.filter(r=>r.type==="block-left").map(r=>r.id));
  if(refs.some(r=>r.type==="block-right"&&left.has(r.id)))return null;
  const blockKind=["self-block","leader-unpairing","block-lift"].includes(value.kind as string);
  if(blockKind!==Object.hasOwn(value,"blockSnapshot"))return null;
  let blockSnapshot:ChoiceBlockSnapshot|undefined;
  if(blockKind){const b=value.blockSnapshot;
   if(!closedJournalObject(b,["schemaVersion","blockId","creatorId","creatorKind","scope","left","right","sourceRefDigest"])
    ||b.schemaVersion!==1||!isJournalUuid(b.blockId)||!isJournalUuid(b.creatorId)||b.creatorId!==value.subjectId
    ||!["member","teen","assisted","leader-unpairing"].includes(b.creatorKind as string)||!["person","household","leader-unpairing"].includes(b.scope as string)
    ||(b.creatorKind==="leader-unpairing")!==(b.scope==="leader-unpairing")
    ||(value.kind==="leader-unpairing"&&b.creatorKind!=="leader-unpairing")||(value.kind==="self-block"&&b.creatorKind==="leader-unpairing")
    ||!hash(b.sourceRefDigest)||!closedArray(b.left,Number.MAX_SAFE_INTEGER)||!closedArray(b.right,Number.MAX_SAFE_INTEGER)
    ||!b.left.length||!b.right.length||!b.left.every(isJournalUuid)||!b.right.every(isJournalUuid)
    ||new Set(b.left).size!==b.left.length||new Set(b.right).size!==b.right.length)return null;
   const leftIds=new Set(b.left);if(b.right.some(id=>leftIds.has(id)))return null;
   blockSnapshot=Object.freeze({schemaVersion:1,blockId:b.blockId,creatorId:b.creatorId,creatorKind:b.creatorKind as ChoiceBlockSnapshot["creatorKind"],
    scope:b.scope as ChoiceBlockSnapshot["scope"],left:Object.freeze([...b.left].sort()),right:Object.freeze([...b.right].sort()),sourceRefDigest:b.sourceRefDigest});
  }
  const event=Object.freeze({schema:"seats.choice-journal.v1" as const,journalId:value.journalId as string,commandId:value.commandId as string,tenantId:value.tenantId as string,
   subjectId:value.subjectId as string|null,contactToken:value.contactToken as string|null,kind:value.kind as ChoiceKind,logicalTime:value.logicalTime,references:Object.freeze(refs),
   ...(blockSnapshot?{blockSnapshot}:{})});
  // Canonical-wire-only text rejects duplicate JSON keys before they can become
  // an ambiguous accepted event. Decoded DB objects are separately shape checked.
  return original!==undefined&&journalCanonicalJson(event)!==original?null:event;
 }catch{return null;}
}
export function canonicalChoiceEvent(event:ChoiceEvent):string {const parsed=parseChoiceEvent(event);if(!parsed)fail();return journalCanonicalJson(parsed);}
export function digestChoiceEvent(event:ChoiceEvent):string{return journalSha256(canonicalChoiceEvent(event));}
export function parseJournalReceipt(value:unknown):JournalReceipt|null{
 if(!closedJournalObject(value,["schema","journalId","tenantId","commandId","eventDigest","sequence","previousHash","headHash","objectVersion","objectDigest"])
  ||value.schema!=="seats.choice-journal-receipt.v1"||![value.journalId,value.tenantId,value.commandId].every(isJournalUuid)
  ||![value.eventDigest,value.previousHash,value.headHash,value.objectDigest].every(hash)||!isJournalDecimal(value.sequence)||!text(value.objectVersion))return null;
 return Object.freeze({...value}) as unknown as JournalReceipt;
}
/** This is not a JSON validator granting permission. It recognizes only an
 * actual object issued after qualified current storage verification in this realm. */
export function readVerifiedJournalReceipt(value:unknown,event:ChoiceEvent):JournalReceipt|null{
 try{if(!value||typeof value!=="object")return null;const bound=verifiedReceipts.get(value);return bound&&bound.eventDigest===digestChoiceEvent(event)?bound.receipt:null;}catch{return null;}
}
interface PendingHead {commandId:string;eventDigest:string;sequence:string;previousHash:string}
interface Head extends JournalServiceBinding {schema:"seats.choice-head.v1";journalId:string;tenantId:string;sequence:string;headHash:string;commandId:string|null;pending:PendingHead|null}
interface RecordBody {schema:"seats.choice-record.v1";event:ChoiceEvent;sequence:string;previousHash:string;previousCommandId:string|null}
const encoder=new TextEncoder();
function framed(...parts:string[]):Buffer {return Buffer.concat(parts.map(p=>{const bytes=Buffer.from(p,"utf8"),size=Buffer.alloc(4);size.writeUInt32BE(bytes.length);return Buffer.concat([size,bytes]);}));}
function strictJson(bytes:Uint8Array):unknown {const raw=Buffer.from(bytes).toString("utf8"),parsed:unknown=JSON.parse(raw);if(journalCanonicalJson(parsed)!==raw)fail("noncanonical-object");return parsed;}
function sameBytes(a:Uint8Array,b:Uint8Array):boolean{return a.length===b.length&&timingSafeEqual(a,b);}

export function createChoiceJournal(options:ChoiceJournalOptions){
 const storage=options.storage,maximum=options.maximumProofEvents;
 if(!storage||!isJournalUuid(storage.journalId)||!isJournalUuid(storage.tenantId)||!isJournalDecimal(storage.generation)||!Number.isSafeInteger(maximum)||maximum<1)fail();
 const scope=Object.freeze({journalId:storage.journalId,tenantId:storage.tenantId,generation:storage.generation});
 const binding=Object.freeze({...options.binding});
 const validBinding=(v:JournalServiceBinding)=>closedJournalObject(v,["serviceId","serviceGeneration","targetBindingDigest"])
  &&isJournalUuid(v.serviceId)&&isJournalDecimal(v.serviceGeneration)&&hash(v.targetBindingDigest);
 if(!validBinding(binding))fail("service-binding");
 const encryption={...options.keys.encryption,bytes:Buffer.from(options.keys.encryption.bytes)},authentication={...options.keys.headAuthentication,bytes:Buffer.from(options.keys.headAuthentication.bytes)};
 if(![encryption.id,encryption.authorityRef,authentication.id,authentication.authorityRef].every(text)
  ||![encryption.id,authentication.id].every(v=>/^[\x21-\x7e]+$/.test(v))||encryption.id===authentication.id
  ||encryption.bytes.length!==32||authentication.bytes.length!==32||sameBytes(encryption.bytes,authentication.bytes))fail("key-configuration");
 // Bind actual receiver methods synchronously. Replacing a root options DTO
 // after an await cannot change storage, key bytes, generation or operations.
 const exclusive=storage.exclusive.bind(storage),readHead=storage.readHead.bind(storage),initializeHead=storage.initializeHead.bind(storage),
  compareHead=storage.compareExchangeHead.bind(storage),readObject=storage.readImmutable.bind(storage),createObject=storage.createImmutable.bind(storage);
 const qualified=isQualifiedJournalStorage(storage);
 const assurance=journalStorageAssurance(storage);
 const genesis=journalSha256(framed("seats.choice-genesis.v1",scope.journalId,scope.tenantId));
 const aad=(command:string)=>framed("seats.choice-object.v1",encryption.id,scope.journalId,scope.tenantId,command);
 const seal=(body:RecordBody)=>{
  const iv=randomBytes(12),cipher=createCipheriv("aes-256-gcm",encryption.bytes,iv);cipher.setAAD(aad(body.event.commandId));
  const ciphertext=Buffer.concat([cipher.update(journalCanonicalJson(body),"utf8"),cipher.final()]);
  return encoder.encode(journalCanonicalJson({schema:"seats.encrypted-choice.v1",keyId:encryption.id,iv:iv.toString("base64"),ciphertext:ciphertext.toString("base64"),tag:cipher.getAuthTag().toString("base64")}));
 };
 const open=(blob:StoredJournalBlob,command:string):RecordBody=>{
  if(!blob||!text(blob.version)||blob.digest!==journalSha256(blob.bytes))fail("object-digest");
  const wire=strictJson(blob.bytes);if(!closedJournalObject(wire,["schema","keyId","iv","ciphertext","tag"])||wire.schema!=="seats.encrypted-choice.v1"||wire.keyId!==encryption.id
   ||![wire.iv,wire.ciphertext,wire.tag].every(v=>typeof v==="string"&&/^[A-Za-z0-9+/]*={0,2}$/.test(v)))fail("object-envelope");
  const iv=Buffer.from(wire.iv as string,"base64"),tag=Buffer.from(wire.tag as string,"base64");if(iv.length!==12||tag.length!==16)fail("object-envelope");
  const decipher=createDecipheriv("aes-256-gcm",encryption.bytes,iv);decipher.setAAD(aad(command));decipher.setAuthTag(tag);
  const body=strictJson(Buffer.concat([decipher.update(Buffer.from(wire.ciphertext as string,"base64")),decipher.final()]));
  if(!closedJournalObject(body,["schema","event","sequence","previousHash","previousCommandId"])||body.schema!=="seats.choice-record.v1"||!isJournalDecimal(body.sequence)
   ||!hash(body.previousHash)||(body.previousCommandId!==null&&!isJournalUuid(body.previousCommandId)))fail("object-record");
  const event=parseChoiceEvent(body.event);if(!event||event.journalId!==scope.journalId||event.tenantId!==scope.tenantId||event.commandId!==command)fail("object-identity");
  return {schema:"seats.choice-record.v1",event,sequence:body.sequence,previousHash:body.previousHash,previousCommandId:body.previousCommandId as string|null};
 };
 const encodeHead=(head:Head)=>{const payload=journalCanonicalJson(head),mac=createHmac("sha256",authentication.bytes).update(framed("seats.choice-head-auth.v1",authentication.id,payload)).digest("hex");
  return encoder.encode(journalCanonicalJson({schema:"seats.authenticated-choice-head.v1",keyId:authentication.id,payload:head,mac}));};
 const decodeHead=(blob:StoredJournalBlob,expectedBinding:JournalServiceBinding=binding):Head=>{
  if(!blob||!text(blob.version)||blob.digest!==journalSha256(blob.bytes))fail("head-digest");
  const wire=strictJson(blob.bytes);if(!closedJournalObject(wire,["schema","keyId","payload","mac"])||wire.schema!=="seats.authenticated-choice-head.v1"||wire.keyId!==authentication.id||!hash(wire.mac))fail("head-envelope");
  const payload=wire.payload;if(!closedJournalObject(payload,["schema","journalId","tenantId","sequence","headHash","commandId","pending","serviceId","serviceGeneration","targetBindingDigest"])||payload.schema!=="seats.choice-head.v1"
   ||payload.journalId!==scope.journalId||payload.tenantId!==scope.tenantId||!(payload.sequence==="0"||isJournalDecimal(payload.sequence))||!hash(payload.headHash)
   ||payload.serviceId!==expectedBinding.serviceId||payload.serviceGeneration!==expectedBinding.serviceGeneration||payload.targetBindingDigest!==expectedBinding.targetBindingDigest
   ||(payload.sequence==="0"?(payload.commandId!==null||payload.headHash!==genesis):!isJournalUuid(payload.commandId)))fail("head-identity");
  if(payload.pending!==null&&(!closedJournalObject(payload.pending,["commandId","eventDigest","sequence","previousHash"])
   ||!isJournalUuid(payload.pending.commandId)||!hash(payload.pending.eventDigest)||payload.pending.sequence!==String(BigInt(payload.sequence as string)+1n)
   ||payload.pending.previousHash!==payload.headHash))fail("head-pending");
  const expected=createHmac("sha256",authentication.bytes).update(framed("seats.choice-head-auth.v1",authentication.id,journalCanonicalJson(payload))).digest();
  if(!sameBytes(expected,Buffer.from(wire.mac,"hex")))fail("head-authentication");return payload as unknown as Head;
 };
 const receipt=(body:RecordBody,blob:StoredJournalBlob):JournalReceipt=>{
  const fields={schema:"seats.choice-chain.v1",journalId:scope.journalId,tenantId:scope.tenantId,sequence:body.sequence,previousHash:body.previousHash,
   commandId:body.event.commandId,eventDigest:digestChoiceEvent(body.event),objectVersion:blob.version,objectDigest:blob.digest};
  return Object.freeze({schema:"seats.choice-journal-receipt.v1",journalId:scope.journalId,tenantId:scope.tenantId,commandId:body.event.commandId,
   eventDigest:fields.eventDigest,sequence:body.sequence,previousHash:body.previousHash,headHash:journalSha256(journalCanonicalJson(fields)),objectVersion:blob.version,objectDigest:blob.digest});
 };
 const prove=async(lease:JournalLease,allowPending=false,expectedBinding:JournalServiceBinding=binding):Promise<JournalProof>=>{
  const blob=await readHead(lease);if(!blob)fail("missing-head");const head=decodeHead(blob,expectedBinding);
  if(BigInt(head.sequence)>BigInt(maximum))fail("proof-budget");
  const entries:{event:ChoiceEvent;receipt:JournalReceipt}[]=[],seen=new Set<string>();let command=head.commandId,expectedHash=head.headHash,sequence=BigInt(head.sequence);
  while(sequence>0n){if(!command||seen.has(command))fail("chain-duplicate");seen.add(command);const object=await readObject(lease,command);if(!object)fail("missing-event");
   const body=open(object,command),r=receipt(body,object);if(body.sequence!==String(sequence)||r.headHash!==expectedHash)fail("chain-gap");
   entries.push(Object.freeze({event:body.event,receipt:r}));sequence--;expectedHash=body.previousHash;command=body.previousCommandId;}
  if(command!==null||expectedHash!==genesis)fail("genesis-mismatch");entries.reverse();
  const final=await readHead(lease);if(!final||final.version!==blob.version||final.digest!==blob.digest)fail("head-changed");
  if(head.pending!==null&&!allowPending)fail("pending-append");
  return Object.freeze({schema:"seats.choice-journal-proof.v1",...scope,assurance,sequence:head.sequence,headHash:head.headHash,headVersion:blob.version,
   binding:Object.freeze({...expectedBinding}),pending:head.pending===null?null:Object.freeze({...head.pending}),entries:Object.freeze(entries)});
 };
 const headData=(p:JournalProof):JournalHeadData=>Object.freeze({schema:"seats.choice-journal-head.v1",journalId:p.journalId,tenantId:p.tenantId,journalGeneration:p.generation,
  sequence:p.sequence,headHash:p.headHash,headVersion:p.headVersion,...p.binding});
 const expectedEvent=(v:unknown)=>{const event=parseChoiceEvent(v);if(!event||event.journalId!==scope.journalId||event.tenantId!==scope.tenantId)fail("event-scope");return event;};
 const journal=Object.freeze({assurance,
  async initialize():Promise<JournalProof>{const p=await exclusive(async lease=>{if(await readHead(lease))fail("head-already-exists");
   await initializeHead(lease,encodeHead({schema:"seats.choice-head.v1",journalId:scope.journalId,tenantId:scope.tenantId,...binding,sequence:"0",headHash:genesis,commandId:null,pending:null}));return prove(lease);});
   if(qualified)verifiedProofs.set(p,{proof:p,challenge:undefined});return p;},
  async prove(challenge?:string):Promise<JournalProof>{if(challenge!==undefined&&!isJournalUuid(challenge))fail("proof-challenge");
   const p=await exclusive(prove);if(qualified)verifiedProofs.set(p,{proof:p,challenge});return p;},
  async fenceForRestore(input:{readonly expectedHead:JournalHeadData;readonly nextBinding:JournalServiceBinding}):Promise<Readonly<{assurance:JournalProof["assurance"];head:JournalHeadData}>>{
   const expected=structuredClone(input.expectedHead),next=Object.freeze(structuredClone(input.nextBinding));
   if(!validBinding(next)||BigInt(next.serviceGeneration)!==BigInt(binding.serviceGeneration)+1n)fail("fence-generation");
   try{const p=await exclusive(async lease=>{const before=await prove(lease);if(journalCanonicalJson(headData(before))!==journalCanonicalJson(expected))fail("fence-cas");
    try{await compareHead(lease,before.headVersion,encodeHead({schema:"seats.choice-head.v1",journalId:scope.journalId,tenantId:scope.tenantId,...next,
      sequence:before.sequence,headHash:before.headHash,commandId:before.entries.at(-1)?.event.commandId??null,pending:null}));}catch{throw new JournalUncertain("fence-write");}
    return prove(lease,false,next);});return Object.freeze({assurance,head:headData(p)});
   }catch(error){if(error instanceof JournalUnavailable)throw error;throw new JournalUncertain("fence-or-release");}
  },
  async append(value:ChoiceEvent):Promise<JournalReceipt>{const event=expectedEvent(value),eventDigest=digestChoiceEvent(event);
   try{return await exclusive(async lease=>{let before=await prove(lease,true);
    if(before.pending&&(before.pending.commandId!==event.commandId||before.pending.eventDigest!==eventDigest))fail("another-pending-command");
    const existing=await readObject(lease,event.commandId);
    if(existing){const body=open(existing,event.commandId),prior=receipt(body,existing);if(digestChoiceEvent(body.event)!==eventDigest)throw new JournalCommandConflict();
     const committed=before.entries.find(e=>e.event.commandId===event.commandId);if(committed){if(journalCanonicalJson(committed.receipt)!==journalCanonicalJson(prior))fail("duplicate-conflict");return prior;}
     // An orphan is reconciled only for this exact command/body and exact next
     // predecessor. Never overwrite an orphan or skip its missing sequence.
     if(!before.pending||body.sequence!==String(BigInt(before.sequence)+1n)||body.previousHash!==before.headHash||body.previousCommandId!==(before.entries.at(-1)?.event.commandId??null))fail("orphan-conflict");
    }
    if(BigInt(before.sequence)+1n>BigInt(maximum))fail("proof-budget");
    if(!before.pending){
     const pending={commandId:event.commandId,eventDigest,sequence:String(BigInt(before.sequence)+1n),previousHash:before.headHash};
     try{await compareHead(lease,before.headVersion,encodeHead({schema:"seats.choice-head.v1",journalId:scope.journalId,tenantId:scope.tenantId,
       ...binding,sequence:before.sequence,headHash:before.headHash,commandId:before.entries.at(-1)?.event.commandId??null,pending}));}
     catch{throw new JournalUncertain("reservation-write");}
     before=await prove(lease,true);if(!before.pending||before.pending.commandId!==event.commandId||before.pending.eventDigest!==eventDigest)fail("reservation-observation");
    }
    const body:RecordBody={schema:"seats.choice-record.v1",event,sequence:String(BigInt(before.sequence)+1n),previousHash:before.headHash,previousCommandId:before.entries.at(-1)?.event.commandId??null};
    let object=existing;
    if(!object){try{object=await createObject(lease,event.commandId,seal(body));}catch{throw new JournalUncertain("event-write");}}
    const decoded=open(object,event.commandId),r=receipt(decoded,object);if(digestChoiceEvent(decoded.event)!==eventDigest)throw new JournalCommandConflict();
    try{await compareHead(lease,before.headVersion,encodeHead({schema:"seats.choice-head.v1",journalId:scope.journalId,tenantId:scope.tenantId,...binding,sequence:r.sequence,headHash:r.headHash,commandId:event.commandId,pending:null}));}
    catch{throw new JournalUncertain("head-write");}
    const after=await prove(lease),observed=after.entries.find(e=>e.event.commandId===event.commandId);
    if(!observed||journalCanonicalJson(observed.receipt)!==journalCanonicalJson(r))fail("append-observation");return r;
   });}catch(error){if(error instanceof JournalUnavailable)throw error;throw new JournalUncertain("append-or-release");}
  },
  async verifyReceipt(value:unknown,submitted:ChoiceEvent):Promise<VerifiedJournalReceipt|null>{try{
   const event=expectedEvent(submitted),r=parseJournalReceipt(value);if(!qualified||!r||r.journalId!==scope.journalId||r.tenantId!==scope.tenantId||r.commandId!==event.commandId||r.eventDigest!==digestChoiceEvent(event))return null;
   const proof=await exclusive(prove),found=proof.entries.find(e=>e.event.commandId===event.commandId);
   if(!found||journalCanonicalJson(found.receipt)!==journalCanonicalJson(r))return null;
   const verified=Object.freeze({...r}) as VerifiedJournalReceipt;verifiedReceipts.set(verified,{receipt:r,eventDigest:r.eventDigest});return verified;
  }catch{return null;}}
 });
 journalInstances.set(journal,Object.freeze({...scope,binding,assurance}));return journal;
}
