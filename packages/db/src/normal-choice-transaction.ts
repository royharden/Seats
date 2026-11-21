/** Fixed server compositions own these real native pools. Connection DATA never
 * qualifies a DB, a receipt, an epoch or a caller's replacement query function.
 * No pool/client escapes this factory. Privileged birth/restore uses its own
 * separate composition. Importing or constructing performs no SQL. */
import {Pool,Client,Connection,Query,type PoolClient,type QueryResult} from "pg";
import {Socket} from "node:net";
import {types} from "node:util";
import {withTransaction,type Tx} from "./tx.ts";

export const NORMAL_CHOICE_ROLE="seats_choice_reconciler";
export const MESSAGING_INGRESS_ROLE="seats_messaging_ingress";
export const WORKER_ROLE="seats_worker";
export class NormalChoiceTransactionHeld extends Error {
 constructor(){super("Ordinary choice reconciliation native connection is unavailable; work remains held.");this.name="NormalChoiceTransactionHeld";}
}
export interface NormalChoiceConnection {
 readonly host:"127.0.0.1"; readonly port:number; readonly database:string;
 readonly password:string; readonly timeoutMs:number;
}
const POOL_CONNECT=Pool.prototype.connect,CLIENT_QUERY=Client.prototype.query,CLIENT_END=Client.prototype.end;
// Pin actual connection establishment, wire submission and native socket paths
// before any controller exists. Class identity alone permits an untouched
// Client.query to run through a replaced Client.connect/Connection.query.
const APPLY=Reflect.apply,TIME=Date.prototype.getTime;
const own=Object.getOwnPropertyDescriptor,proto=Object.getPrototypeOf,keys=Reflect.ownKeys,isProxy=types.isProxy;
const INVALID=Symbol("invalid native descriptor");
interface PrototypePin {object:object;parent:object|null;descriptors:Map<PropertyKey,PropertyDescriptor>}
const pins:PrototypePin[]=[],visited=new Set<object>();
for(const start of [Pool.prototype,Client.prototype,Connection.prototype,Query.prototype,Socket.prototype]){
 for(let current:object|null=start;current&&current!==Object.prototype;current=proto(current)){
  if(visited.has(current))break;visited.add(current);
  pins.push({object:current,parent:proto(current),descriptors:new Map(keys(current).map(key=>[key,own(current,key)!]))});
 }
}
function prototypesIntact():boolean{
 for(const pin of pins){
  if(isProxy(pin.object)||proto(pin.object)!==pin.parent||keys(pin.object).length!==pin.descriptors.size)return false;
  for(const [key,before] of pin.descriptors){
   const after=own(pin.object,key);
   if(!after||after.value!==before.value||after.get!==before.get||after.set!==before.set
    ||after.writable!==before.writable||after.enumerable!==before.enumerable||after.configurable!==before.configurable)return false;
  }
 }
 return true;
}
function dataMember(value:object,key:PropertyKey):unknown{
 for(let current:object|null=value;current;current=proto(current)){
  if(isProxy(current))return INVALID;
  const descriptor=own(current,key);if(descriptor)return "value" in descriptor?descriptor.value:INVALID;
 }
 return INVALID;
}
function methodsIntact(value:object,prototype:object):boolean{
 if(isProxy(value)||proto(value)!==prototype)return false;
 for(const key of keys(prototype)){
  const descriptor=own(prototype,key)!;
  if(key!=="constructor"&&typeof descriptor.value==="function"&&dataMember(value,key)!==descriptor.value)return false;
 }
 return true;
}
const ADDRESS=own(Socket.prototype,"remoteAddress")?.get,PORT=own(Socket.prototype,"remotePort")?.get;
function socketEndpoint(socket:Socket,port:number,host:string):boolean{
 if(!ADDRESS||!PORT||!methodsIntact(socket,Socket.prototype)||own(socket,"remoteAddress")||own(socket,"remotePort"))return false;
 const destroyed=own(socket,"destroyed");if(destroyed&&!("value" in destroyed))return false;
 try{return APPLY(PORT,socket,[])===port&&[host,"::ffff:127.0.0.1"].includes(APPLY(ADDRESS,socket,[])??"")&&dataMember(socket,"connecting")===false&&!socket.destroyed;}
 catch{return false;}
}
const registrations=new WeakMap<Pool,Qualification>();
interface ActiveServiceTransaction {
 readonly database:string;readonly role:typeof WORKER_ROLE|typeof MESSAGING_INGRESS_ROLE;
 readonly query:Tx["query"];intact():void;
}
// Only the private original-withTransaction work wrapper can enter this map.
// Deleting it before returning work also excludes the pending COMMIT phase.
const activeServiceTransactions=new WeakMap<Tx,ActiveServiceTransaction>();
const NATIVE_APPLY=Reflect.apply;
const NATIVE_TARGET_SQL="SELECT database_name,database_oid::text AS database_oid,system_identifier,server_started_micros FROM public.seats_native_service_target_identity30()";
export interface NativeServiceTargetIdentity {
 readonly databaseName:string;readonly databaseOid:string;
 readonly systemIdentifier:string;readonly serverStartedMicros:string;
}


type NativeQuery=<T extends Record<string,unknown>>(sql:string,params?:readonly unknown[])=>Promise<T[]>;
interface QualifiedClient {query:NativeQuery;release(discard:boolean):void;}
interface Qualification {beforeConnect():void;acquired(client:PoolClient):QualifiedClient;}
const hold=():never=>{throw new NormalChoiceTransactionHeld();};

/** Called only by the original transaction engine. An unregistered pool gets
 * no qualification; the ordinary reconciler cannot accept such a pool. */
export function normalChoiceQualification(pool:Pool):Qualification|null {
 if(types.isProxy(pool))return null;
 return registrations.get(pool)??null;
}

/** Observed metadata DATA only. This is not a profile, permission or accepted
 * epoch. The fixed service composition compares it with its trusted profile.
 * Shaped/cloned/proxied/generic/normal/outside-work Tx values are refused before
 * reading a query getter or issuing SQL. The original Tx object is never replaced. */
export async function readNativeServiceTargetIdentity(originalTx:Tx):Promise<NativeServiceTargetIdentity>{
 if(!originalTx||typeof originalTx!=="object"||types.isProxy(originalTx))return hold();
 const active=activeServiceTransactions.get(originalTx);if(!active||![WORKER_ROLE,MESSAGING_INGRESS_ROLE].includes(active.role))return hold();
 const descriptor=Object.getOwnPropertyDescriptor(originalTx,"query");
 if(!descriptor||!Object.hasOwn(descriptor,"value")||descriptor.value!==active.query)return hold();
 active.intact();let rows:unknown;
 // Direct captured-intrinsic apply binds the original query to originalTx.
 // No function.call/apply property or accessor is consulted.
 try{rows=await NATIVE_APPLY(active.query,originalTx,[NATIVE_TARGET_SQL]);}catch{hold();}
 if(activeServiceTransactions.get(originalTx)!==active)return hold();active.intact();
 if(!Array.isArray(rows)||types.isProxy(rows)||rows.length!==1
  ||Reflect.ownKeys(rows).some(k=>k!=="0"&&k!=="length"))return hold();
 const element=Object.getOwnPropertyDescriptor(rows,"0");if(!element||!Object.hasOwn(element,"value"))return hold();
 const row:unknown=element.value;
 if(!row||typeof row!=="object"||types.isProxy(row)
  ||![Object.prototype,null].includes(Object.getPrototypeOf(row)))return hold();
 const keys=["database_name","database_oid","system_identifier","server_started_micros"] as const;
 const descriptors=Object.getOwnPropertyDescriptors(row);
 if(Reflect.ownKeys(descriptors).length!==4||keys.some(k=>!Object.hasOwn(descriptors,k)||!Object.hasOwn(descriptors[k]!,"value")))return hold();
 const database_name:unknown=descriptors.database_name!.value,database_oid:unknown=descriptors.database_oid!.value;
 const system_identifier:unknown=descriptors.system_identifier!.value,server_started_micros:unknown=descriptors.server_started_micros!.value;
 const positive=(value:unknown,max:bigint,digits:number):value is string=>typeof value==="string"
  &&value.length<=digits&&/^[1-9][0-9]*$/.test(value)&&BigInt(value)<=max;
 if(typeof database_name!=="string"||database_name!==active.database
  ||!positive(database_oid,4294967295n,10)||!positive(system_identifier,18446744073709551615n,20)
  ||!positive(server_started_micros,9223372036854775807n,19))return hold();
 return Object.freeze({databaseName:database_name,databaseOid:database_oid,systemIdentifier:system_identifier,serverStartedMicros:server_started_micros});
}

/** Internal server composition: the caller supplies work, never a permission
 * checker or a substitute pool/Client/query/Socket. Native transaction guards
 * are issued in this module's private map and consumed by the original engine. */
export function createNormalChoiceTransactions(submitted:NormalChoiceConnection){
 return createFixedRoleTransactions(submitted,NORMAL_CHOICE_ROLE);
}

/** A fixed server bootstrap can choose a named composition, never submit a role
 * or substitute native transport. These APIs qualify native transport custody
 * only; the actual domain pipeline must check its own catalog/LOGIN/ACL/context. */
export function createMessagingIngressTransactions(submitted:NormalChoiceConnection){
 return createFixedRoleTransactions(submitted,MESSAGING_INGRESS_ROLE);
}
export function createWorkerTransactions(submitted:NormalChoiceConnection){
 return createFixedRoleTransactions(submitted,WORKER_ROLE);
}

function createFixedRoleTransactions(submitted:NormalChoiceConnection,role:typeof NORMAL_CHOICE_ROLE|typeof MESSAGING_INGRESS_ROLE|typeof WORKER_ROLE){
 if(!prototypesIntact())hold();
 if(!submitted||typeof submitted!=="object"||types.isProxy(submitted)
  ||Reflect.ownKeys(submitted).length!==5
  ||!["host","port","database","password","timeoutMs"].every(k=>Object.hasOwn(submitted,k)))hold();
 if(Object.values(Object.getOwnPropertyDescriptors(submitted)).some(d=>!("value" in d)))hold();
 const c=(()=>{try{return structuredClone(submitted);}catch{return hold();}})();
 if(c.host!=="127.0.0.1"||!Number.isSafeInteger(c.port)||c.port<1||c.port>65535
  ||typeof c.database!=="string"||!/^[a-z][a-z0-9_]{0,62}$/.test(c.database)
  ||typeof c.password!=="string"||c.password.length<1
  ||!Number.isSafeInteger(c.timeoutMs)||c.timeoutMs<1||c.timeoutMs>30000)hold();
 const options={host:c.host,port:c.port,database:c.database,user:role,password:c.password,
  ssl:false as const,max:1,idleTimeoutMillis:1000,allowExitOnIdle:true,
  connectionTimeoutMillis:c.timeoutMs,statement_timeout:c.timeoutMs,query_timeout:c.timeoutMs};
 const expectedOptions=Object.freeze({...options});
 const pool=new Pool({...expectedOptions}),end=pool.end;
 let failed=false,closed=false;
 const fail=():never=>{failed=true;return hold();};
 pool.on("error",()=>{failed=true;});
 const intact=()=>{
  if(failed||closed||!prototypesIntact()||types.isProxy(pool)||Object.getPrototypeOf(pool)!==Pool.prototype
   ||Pool.prototype.connect!==POOL_CONNECT||Client.prototype.query!==CLIENT_QUERY||Client.prototype.end!==CLIENT_END
   ||dataMember(pool,"connect")!==POOL_CONNECT||dataMember(pool,"Client")!==Client)fail();
  const actual=pool.options as unknown as Record<string,unknown>;
  for(const [key,value] of Object.entries(expectedOptions))if(dataMember(actual,key)!==value)fail();
 };
 const qualification:Qualification={
  beforeConnect:intact,
  acquired(client){
   // The actual captured native connect was invoked on our hidden native pool.
   // Client/query and the connected socket must still be native and exact.
   const connection=dataMember(client,"connection");
   const stream=connection&&typeof connection==="object"?dataMember(connection,"stream"):null;
   if(!prototypesIntact()||!methodsIntact(client,Client.prototype)||dataMember(client,"query")!==CLIENT_QUERY||dataMember(client,"end")!==CLIENT_END
    ||!connection||typeof connection!=="object"||!methodsIntact(connection,Connection.prototype)
    ||!(stream instanceof Socket)||!socketEndpoint(stream,c.port,c.host)){
    failed=true;
    // Real pool-owned clients are discarded. Never invoke a supplied query.
    if(!types.isProxy(client)&&Object.getPrototypeOf(client)===Client.prototype){
     client.release(true);
    }
    hold();
   }
   const connectedStream=stream as Socket;
   const nativeConnection=connection as Connection;
   const release=client.release,query=CLIENT_QUERY;
   let dead=false,released=false;
   const onError=()=>{dead=true;failed=true;};client.on("error",onError);
   const clientIntact=(cleanup=false)=>{
    const parameters=(client as unknown as {connectionParameters:{user:string;database:string;host:string;port:number}}).connectionParameters;
    if(closed||dead||released||(!cleanup&&failed)||!prototypesIntact()||!methodsIntact(client,Client.prototype)
     ||dataMember(client,"query")!==query||query!==CLIENT_QUERY
     ||Pool.prototype.connect!==POOL_CONNECT||dataMember(pool,"connect")!==POOL_CONNECT||dataMember(client,"release")!==release||dataMember(client,"end")!==CLIENT_END
     ||parameters?.user!==role||parameters?.database!==c.database
     ||parameters?.host!==c.host||Number(parameters?.port)!==c.port
     ||dataMember(client,"connection")!==nativeConnection||!methodsIntact(nativeConnection,Connection.prototype)
     ||dataMember(nativeConnection,"stream")!==connectedStream||!socketEndpoint(connectedStream,c.port,c.host))fail();
   };
   return Object.freeze({
    async query<T extends Record<string,unknown>>(sql:string,params:readonly unknown[]=[]):Promise<T[]>{
     const cleanup=sql==="ROLLBACK";clientIntact(cleanup);
     if(typeof sql!=="string"||!Array.isArray(params)||isProxy(params))fail();
     try{
      // Copy parameter DATA before submitting to pg; caller objects/functions
      // cannot execute a toPostgres hook inside the captured protocol call.
      const copied=structuredClone(params);
      const pending:unknown[]=[copied],seen=new Set<object>();
      while(pending.length){const v=pending.pop();if(!v||typeof v!=="object"||seen.has(v))continue;seen.add(v);
       if(v instanceof Date){if(!Number.isFinite(APPLY(TIME,v,[])))fail();continue;}
       if(ArrayBuffer.isView(v)||v instanceof ArrayBuffer)continue;
       if("toPostgres" in v||"toJSON" in v)fail();
       for(const d of Object.values(Object.getOwnPropertyDescriptors(v)))if("value" in d)pending.push(d.value);else fail();
      }
      clientIntact(cleanup);
      const invoke=query as (sql:string,params:unknown[])=>Promise<QueryResult<Record<string,unknown>>>;
      const result=await APPLY(invoke,client,[sql,copied as unknown[]]);clientIntact(cleanup);
      return result.rows as T[];
     }catch(error){failed=true;throw error;}
    },
    release(_discard:boolean){
     if(released)hold();released=true;
     // Each original transaction owns and discards its connection. No uncertain
     // native state can leak through the pool to the next saga phase.
     client.once("end",()=>client.off("error",onError));
     APPLY(release,client,[true]);
    }
   });
  }
 };
 registrations.set(pool,qualification);
 return Object.freeze({
  async run<T>(work:(tx:Tx)=>Promise<T>):Promise<T>{
   intact();return withTransaction(pool,async originalTx=>{
    if(role===NORMAL_CHOICE_ROLE)return work(originalTx);
    if(types.isProxy(originalTx)||Object.getPrototypeOf(originalTx)!==Object.prototype||!Object.isFrozen(originalTx))hold();
    const descriptor=Object.getOwnPropertyDescriptor(originalTx,"query");
    if(!descriptor||!Object.hasOwn(descriptor,"value")||typeof descriptor.value!=="function")return hold();
    const query=descriptor.value as Tx["query"];
    const active=Object.freeze({database:c.database,role,query,intact});
    activeServiceTransactions.set(originalTx,active);
    try{return await work(originalTx);}finally{activeServiceTransactions.delete(originalTx);}
   });
  },
  async close():Promise<void>{if(closed)return;closed=true;registrations.delete(pool);const finish=end as ()=>Promise<void>;await APPLY(finish,pool,[]);}
 });
}
