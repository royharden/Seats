/** Genuine local filesystem implementation for an explicitly owned namespace.
 * Qualified only after actual file/directory barriers, no-replace publication,
 * private ownership and exclusive-create checks. Windows requires the pinned
 * native helper and explicit approved host tools; unknown/network filesystems
 * fail closed. This does not claim append-only security against the host owner,
 * physical-media durability beyond OS/fsync guarantees or a live object service.
 * No automatic stale-lock removal, lock theft, object overwrite or key storage.
 */
import * as fs from "node:fs/promises";
import * as fsSync from "node:fs";
import { constants } from "node:fs";
import path from "node:path";
import { randomUUID, createHash, timingSafeEqual } from "node:crypto";
import {spawnSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import type { JournalLease, JournalStorage, StoredJournalBlob } from "./choice-journal.ts";

export type LocalJournalAssurance="qualified-posix-local"|"qualified-windows-local";
interface NativeProcessObservation {pid:number;argv:readonly string[];kind:string;status:number|null;stdoutVerified:boolean}
const qualified=new WeakMap<object,{assurance:LocalJournalAssurance;native:NativeProcessObservation[]}>();
export function isQualifiedJournalStorage(value:unknown):boolean{return !!value&&typeof value==="object"&&qualified.has(value);}
export function journalStorageAssurance(value:unknown):LocalJournalAssurance|"unqualified-port"{return value&&typeof value==="object"?qualified.get(value)?.assurance??"unqualified-port":"unqualified-port";}
/** Diagnostic metadata from actual owned child calls, never a qualification issuer. */
export function journalStorageNativeObservations(value:unknown):readonly Readonly<NativeProcessObservation>[] {
 const entry=value&&typeof value==="object"?qualified.get(value):undefined;return entry?Object.freeze(entry.native.map(v=>Object.freeze({...v,argv:Object.freeze([...v.argv])}))):Object.freeze([]);
}
export class LocalJournalUnqualified extends Error {constructor(){super("Local journal storage unavailable; operator reconciliation required.");this.name="LocalJournalUnqualified";}}
function fail():never{throw new LocalJournalUnqualified();}
const sha=(v:Uint8Array)=>createHash("sha256").update(v).digest("hex");
const uuid=(v:unknown):v is string=>typeof v==="string"&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const decimal=(v:unknown):v is string=>typeof v==="string"&&/^[1-9]\d*$/.test(v);
const same=(a:Uint8Array,b:Uint8Array)=>a.length===b.length&&timingSafeEqual(a,b);
function contains(a:string,b:string):boolean{const relative=path.relative(a,b);return relative===""||(!relative.startsWith(`..${path.sep}`)&&relative!==".."&&!path.isAbsolute(relative));}
export interface LocalJournalStorageOptions {
 readonly root:string; readonly primaryRoots:readonly string[]; readonly backupRoots:readonly string[];
 readonly journalId:string; readonly tenantId:string; readonly generation:string;
 readonly mode:"create-new"|"open-existing";
 /** Explicit operation provenance only; never a boolean permission or secret. */
 readonly storageAuthorityRef:string;
 readonly windows?:{readonly pythonExecutable:string;readonly powershellExecutable:string;readonly maximumNamespaceEntries:number};
}
interface Held {handle:fs.FileHandle;ino:bigint;dev:bigint;nonce:Buffer}

export async function createLocalJournalStorage(submitted:LocalJournalStorageOptions):Promise<JournalStorage>{
 // No filesystem touch at all on platforms lacking the implemented guarantees.
 const windows=process.platform==="win32";
 if(process.platform!=="linux"&&!windows)fail();
 const options=structuredClone(submitted);
 if(windows&&(!options?.windows||Object.keys(options.windows).sort().join(",")!=="maximumNamespaceEntries,powershellExecutable,pythonExecutable"
  ||![options.windows.pythonExecutable,options.windows.powershellExecutable].every(v=>typeof v==="string"&&path.isAbsolute(v)&&/^[a-z]:[\\/]/i.test(v))
  ||!Number.isSafeInteger(options.windows.maximumNamespaceEntries)||options.windows.maximumNamespaceEntries<1||options.windows.maximumNamespaceEntries>2147483647))fail();
 if(!options||!path.isAbsolute(options.root)||!uuid(options.journalId)||!uuid(options.tenantId)||!decimal(options.generation)
  ||!["create-new","open-existing"].includes(options.mode)||typeof options.storageAuthorityRef!=="string"||!options.storageAuthorityRef.trim()
  ||!Array.isArray(options.primaryRoots)||!options.primaryRoots.length||!Array.isArray(options.backupRoots)||!options.backupRoots.length
  ||[...options.primaryRoots,...options.backupRoots].some(p=>!path.isAbsolute(p)))fail();
 const root=await fs.realpath(options.root);
 const samePath=(a:string,b:string)=>windows?a.toLowerCase()===b.toLowerCase():a===b;
 if(!samePath(root,path.resolve(options.root)))fail(); // no symlink/junction roots
 const rootStat=await fs.lstat(root,{bigint:true});if(!rootStat.isDirectory()||rootStat.isSymbolicLink()||(!windows&&(rootStat.mode&0o077n)!==0n))fail();
 const protectedRoots=await Promise.all([...options.primaryRoots,...options.backupRoots].map(p=>fs.realpath(p)));
 if(protectedRoots.some(p=>contains(root,p)||contains(p,root)))fail();
 // Restrict actual qualification to known local filesystem implementations.
 // Linux statfs magic values: ext2/3/4, XFS, Btrfs, tmpfs. tmpfs is NOT durable
 // across restart and is deliberately excluded, as are overlay/network/FUSE.
 const native:NativeProcessObservation[]=[];
 let nativeIo:typeof fsSync|undefined,rootMetadata:((directory:string,mode:"root"|"namespace")=>void)|undefined;
 if(windows){
  const win=options.windows!;
  for(const exe of [win.pythonExecutable,win.powershellExecutable]){const st=await fs.lstat(exe);if(!st.isFile()||st.isSymbolicLink())fail();}
  const helpers={"win-directory-barrier.py":"8ae8f3299b747e60deb277bc122f4de077fc69bd0d249a93ca4f5107bfb4ccda",
   "windows-storage-io.mjs":"28c7d4af39a5b43b882402846158e67b6ddab0d33441f0f2016730b86c1d26f5",
   "subprocess-boundary.mjs":"71910b66a5f74783c99418949bc4e9b949a08fcaf9f4a74994f24e67f4cfae1d",
   "journal-windows-root.ps1":"5783f15514904b00b4f4b0459a79daf8450628f3c059b1ee75df9580ce770344"};
  const helperPath=(name:string)=>fileURLToPath(new URL(name,import.meta.url));
  const validateHelpers=()=>{for(const [name,digest] of Object.entries(helpers)){const file=helperPath(name),st=fsSync.lstatSync(file);
   if(!st.isFile()||st.isSymbolicLink()||sha(fsSync.readFileSync(file))!==digest)fail();}};
  validateHelpers();
  const {childEnvironment}=await import("./subprocess-boundary.mjs"),environment=Object.freeze({...childEnvironment()});
  const guard=()=>{validateHelpers();const st=fsSync.lstatSync(root,{bigint:true});if(!st.isDirectory()||st.isSymbolicLink()||st.ino!==rootStat.ino||st.dev!==rootStat.dev||!samePath(fsSync.realpathSync(root),root))fail();};
  rootMetadata=(directory,mode)=>{guard();const actual=fsSync.realpathSync(directory);if(!contains(root,actual))fail();
   const script=fsSync.readFileSync(helperPath("journal-windows-root.ps1"),"utf8"),args=["-NoLogo","-NoProfile","-NonInteractive","-EncodedCommand",Buffer.from(script,"utf16le").toString("base64")];
   const result=spawnSync(win.powershellExecutable,args,{encoding:"utf8",windowsHide:true,timeout:20000,env:{...environment},input:JSON.stringify({root:actual,mode,maximumEntries:win.maximumNamespaceEntries})});
   const verified=!result.error&&result.status===0&&result.stdout.trim()==='{"root_qualification":"qualified"}';
   native.push({pid:result.pid,argv:[win.powershellExecutable,...args],kind:"root-metadata",status:result.status,stdoutVerified:verified});if(!verified)fail();
  };
  rootMetadata(root,"root");
  const {createWindowsStorageIO}=await import("./windows-storage-io.mjs");
  const actualRun:typeof spawnSync=((command:string,args:readonly string[],settings:Parameters<typeof spawnSync>[2])=>{
   const result=spawnSync(command,[...args],settings as never);native.push({pid:result.pid,argv:[command,...args],kind:"directory-flush",status:result.status,
    stdoutVerified:result.status===0&&String(result.stdout).trim()==='{"directory_barrier":"flushed"}'});return result;
  }) as typeof spawnSync;
  nativeIo=createWindowsStorageIO({python:win.pythonExecutable,helper:helperPath("win-directory-barrier.py"),privateRoot:root,authorize:guard,run:actualRun,environment:()=>({...environment})});
 }else{const stats=await fs.statfs(root,{bigint:true});if(![0xef53n,0x58465342n,0x9123683en].includes(stats.type))fail();}
 const directorySync=async(dir:string)=>{if(nativeIo){const fd=nativeIo.openSync(dir,"r");try{nativeIo.fsyncSync(fd);}finally{nativeIo.closeSync(fd);}return;}
  const h=await fs.open(dir,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);try{await h.sync();}finally{await h.close();}};
 // Actual barriers, with no replacement of existing data. Failure leaves a
 // uniquely named probe for operator inspection rather than deleting blindly.
 const probe=path.join(root,`.barrier-${randomUUID()}`),renamed=`${probe}.renamed`;
 const ph=await fs.open(probe,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
 try{await ph.writeFile("seats-journal-fsync-probe");await ph.sync();}finally{await ph.close();}
 await directorySync(root);await fs.rename(probe,renamed);await directorySync(root);
 const rh=await fs.open(renamed,constants.O_RDONLY|constants.O_NOFOLLOW);try{if((await rh.readFile("utf8"))!=="seats-journal-fsync-probe")fail();}finally{await rh.close();}
 const linked=`${renamed}.link`;await fs.link(renamed,linked);await directorySync(root);
 try{await fs.link(renamed,linked);fail();}catch(error){if(!(error&&typeof error==="object"&&"code" in error&&error.code==="EEXIST"))throw error;}
 const originalStat=await fs.lstat(renamed,{bigint:true}),linkStat=await fs.lstat(linked,{bigint:true});
 if(originalStat.ino!==linkStat.ino||originalStat.dev!==linkStat.dev||linkStat.nlink!==2n)fail();
 await fs.unlink(linked);await directorySync(root);
 await fs.unlink(renamed);await directorySync(root);
 const namespace=path.join(root,`${options.journalId}-${options.tenantId}`),events=path.join(namespace,"events"),headPath=path.join(namespace,"HEAD"),generationPath=path.join(namespace,"GENERATION"),lockPath=path.join(namespace,"WRITER.lock");
 let fresh=options.mode==="create-new";
 const writeNew=async(file:string,bytes:Uint8Array)=>{const h=await fs.open(file,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
  try{await h.writeFile(bytes);await h.sync();}finally{await h.close();}await directorySync(path.dirname(file));};
 if(fresh){await fs.mkdir(namespace,{mode:0o700});await directorySync(root);await fs.mkdir(events,{mode:0o700});await directorySync(namespace);
  await writeNew(generationPath,Buffer.from(options.generation,"utf8"));}
 const nstat=await fs.lstat(namespace,{bigint:true}),estat=await fs.lstat(events,{bigint:true});
 if(!nstat.isDirectory()||!estat.isDirectory()||nstat.isSymbolicLink()||estat.isSymbolicLink()||(!windows&&((nstat.mode&0o077n)!==0n||(estat.mode&0o077n)!==0n)))fail();
 if(rootMetadata)rootMetadata(namespace,"namespace");
 const readBytes=async(file:string,allowCommittedTemporaryLink=false):Promise<Buffer|null>=>{let before:fsSync.BigIntStats,handle:fs.FileHandle;
  try{before=await fs.lstat(file,{bigint:true});if(!before.isFile()||before.isSymbolicLink())fail();handle=await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW);}
  catch(error){if(error&&typeof error==="object"&&"code" in error&&error.code==="ENOENT")return null;throw error;}
  try{const st=await handle.stat({bigint:true});if(!st.isFile()||st.ino!==before.ino||st.dev!==before.dev
   ||(st.nlink!==1n&&!(allowCommittedTemporaryLink&&st.nlink===2n))||(!windows&&(st.mode&0o077n)!==0n))fail();
   const bytes=await handle.readFile(),after=await fs.lstat(file,{bigint:true});
   if(!after.isFile()||after.isSymbolicLink()||after.ino!==st.ino||after.dev!==st.dev)fail();return bytes;
  }finally{await handle.close();}};
 const generation=async()=>{const value=await readBytes(generationPath);if(!value||value.toString("utf8")!==options.generation)fail();};
 await generation();
 const leases=new WeakMap<object,Held>();
 const ensure=async(lease:JournalLease)=>{const held=leases.get(lease);if(!held)fail();await generation();
  const ns=await fs.lstat(namespace,{bigint:true}),es=await fs.lstat(events,{bigint:true});
  if(ns.ino!==nstat.ino||ns.dev!==nstat.dev||es.ino!==estat.ino||es.dev!==estat.dev||ns.isSymbolicLink()||es.isSymbolicLink())fail();
  const actual=await fs.lstat(lockPath,{bigint:true});if(actual.ino!==held.ino||actual.dev!==held.dev||!actual.isFile()||actual.nlink!==1n)fail();
  const bytes=await readBytes(lockPath);if(!bytes||!same(bytes,held.nonce))fail();return held;};
 const blob=(bytes:Buffer):StoredJournalBlob=>Object.freeze({bytes:Uint8Array.from(bytes),digest:sha(bytes),version:`sha256:${sha(bytes)}`});
 const read=async(file:string,allowCommittedTemporaryLink=false)=>{const bytes=await readBytes(file,allowCommittedTemporaryLink);return bytes===null?null:blob(bytes);};
 const backend:JournalStorage=Object.freeze({journalId:options.journalId,tenantId:options.tenantId,generation:options.generation,
  async exclusive<T>(work:(lease:JournalLease)=>Promise<T>):Promise<T>{
   await generation();const handle=await fs.open(lockPath,constants.O_RDWR|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
   const nonce=Buffer.from(randomUUID(),"utf8");
   try{await handle.writeFile(nonce);await handle.sync();await directorySync(namespace);
   // Prove a second exclusive create really fails before admitting work.
   try{const duplicate=await fs.open(lockPath,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);await duplicate.close();fail();}
   catch(error){if(!(error&&typeof error==="object"&&"code" in error&&error.code==="EEXIST"))throw error;}
   }catch(error){await handle.close();throw error;}
   const st=await handle.stat({bigint:true}),lease=Object.freeze({}) as JournalLease;leases.set(lease,{handle,ino:st.ino,dev:st.dev,nonce});
   let value:T;let failure:unknown;let failed=false;
   try{await ensure(lease);value=await work(lease);await ensure(lease);}catch(error){failed=true;failure=error;}
   // Release is part of the durable ACK boundary. If the lock identity changed
   // or barriers fail, leave the namespace held; never unlink another writer.
   let closed=false;try{await ensure(lease);await handle.close();closed=true;await ensure(lease);await fs.unlink(lockPath);await directorySync(namespace);}
   finally{leases.delete(lease);if(!closed)await handle.close();}
   if(failed)throw failure;return value!;
  },
  async readHead(lease:JournalLease){await ensure(lease);return read(headPath);},
  async initializeHead(lease:JournalLease,bytes:Uint8Array){await ensure(lease);if(!fresh||await read(headPath))fail();await writeNew(headPath,bytes);fresh=false;return blob(Buffer.from(bytes));},
  async compareExchangeHead(lease:JournalLease,expectedVersion:string,bytes:Uint8Array){await ensure(lease);const prior=await read(headPath);if(!prior||prior.version!==expectedVersion)fail();
   const temporary=path.join(namespace,`.head-${randomUUID()}.pending`);await writeNew(temporary,bytes);await ensure(lease);
   const current=await read(headPath);if(!current||current.version!==expectedVersion)fail();
   await fs.rename(temporary,headPath);await directorySync(namespace);await ensure(lease);
   const observed=await read(headPath);if(!observed||observed.digest!==sha(bytes))fail();return observed;
  },
  async readImmutable(lease:JournalLease,commandId:string){await ensure(lease);if(!uuid(commandId))fail();return read(path.join(events,commandId),true);},
  async createImmutable(lease:JournalLease,commandId:string,bytes:Uint8Array){await ensure(lease);if(!uuid(commandId))fail();const file=path.join(events,commandId);
   // Publish a completely fsynced inode with atomic NO-REPLACE hard-link
   // creation. A partial write can leave only an unreferenced encrypted temp,
   // never a partial per-command object. A crash after link may retain both
   // owned names; two links to this complete inode are an explicit valid state.
   const temporary=path.join(events,`.event-${commandId}-${randomUUID()}.pending`);await writeNew(temporary,bytes);await ensure(lease);
   await fs.link(temporary,file);await directorySync(events);
   const committed=await read(file,true);if(!committed||committed.digest!==sha(bytes))fail();
   await fs.unlink(temporary);await directorySync(events);await ensure(lease);
   const observed=await read(file,true);if(!observed||observed.digest!==sha(bytes))fail();return observed;}
 });
 // Private issuance prevents a caller's JSON label or injected test store from
 // becoming a qualified backend. No key bytes are written to this namespace.
 qualified.set(backend,{assurance:windows?"qualified-windows-local":"qualified-posix-local",native});return backend;
}
