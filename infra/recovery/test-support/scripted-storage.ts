/** Scripted protocol storage only. Never qualified durable storage. */
import assert from "node:assert/strict";
import {journalSha256,type JournalStorage,type JournalLease,type StoredJournalBlob} from "../choice-journal.ts";
const id=(n:number)=>`20000000-0000-4000-8000-${String(n).padStart(12,"0")}`;
const cloneBlob=(b:StoredJournalBlob|null)=>b===null?null:{bytes:Uint8Array.from(b.bytes),version:b.version,digest:b.digest};
export const scriptedBlob=(bytes:Uint8Array):StoredJournalBlob=>({bytes:Uint8Array.from(bytes),version:`sha256:${journalSha256(bytes)}`,digest:journalSha256(bytes)});
const blob=scriptedBlob;
export class ScriptedJournalStorage implements JournalStorage {
 readonly journalId=id(1);readonly tenantId=id(2);readonly generation="1";actualGeneration="1";
 head:StoredJournalBlob|null=null;objects=new Map<string,StoredJournalBlob>();initialized=false;headWrites=0;
 calls:string[]=[];fault:(phase:string)=>void=()=>{};private tail=Promise.resolve();private current:JournalLease|null=null;
 private check(lease:JournalLease){assert.equal(lease,this.current);assert.equal(this.generation,this.actualGeneration,"exact writer generation");}
 async exclusive<T>(work:(lease:JournalLease)=>Promise<T>):Promise<T>{
  let release!:()=>void;const prior=this.tail;this.tail=new Promise<void>(r=>{release=r;});await prior;
  const lease=Object.freeze({}) as JournalLease;this.current=lease;
  try{this.check(lease);this.calls.push("acquire");const result=await work(lease);this.fault("release");this.check(lease);return result;}
  finally{this.current=null;release();this.calls.push("release");}
 }
 async readHead(lease:JournalLease){this.check(lease);this.calls.push("read-head");this.fault("read-head");return cloneBlob(this.head);}
 async initializeHead(lease:JournalLease,bytes:Uint8Array){this.check(lease);assert.equal(this.initialized,false);assert.equal(this.head,null);assert.equal(this.objects.size,0);
  this.initialized=true;this.head=blob(bytes);return cloneBlob(this.head)!;}
 async compareExchangeHead(lease:JournalLease,expected:string,bytes:Uint8Array){this.check(lease);assert.equal(this.head?.version,expected);this.headWrites++;
  const phase=this.headWrites%2===1?"reserve":"commit";this.fault(`${phase}-before`);this.head=blob(bytes);this.calls.push(phase);this.fault(`${phase}-after`);return cloneBlob(this.head)!;}
 async readImmutable(lease:JournalLease,commandId:string){this.check(lease);this.calls.push("read-object");this.fault("read-object");return cloneBlob(this.objects.get(commandId)??null);}
 async createImmutable(lease:JournalLease,commandId:string,bytes:Uint8Array){this.check(lease);this.fault("event-before");assert.equal(this.objects.has(commandId),false);
  const stored=blob(bytes);this.objects.set(commandId,stored);this.calls.push("event");this.fault("event-after");return cloneBlob(stored)!;}
}
