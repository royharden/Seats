import type {PublicationTx} from "../../../../packages/domain/dispatch/src/publication-sql.ts";
import {types} from "node:util";
const IS_PROXY=types.isProxy,APPLY=Reflect.apply;

import {databaseTimestampMicros,databaseTimestampISO,observeDatabaseClockBatch,databaseClockHistoryFailed} from "../../../../packages/shared/src/database-clock.ts";
export {databaseTimestampMicros,databaseTimestampISO,observeDatabaseClockBatch,databaseClockHistoryFailed} from "../../../../packages/shared/src/database-clock.ts";

/** Custody only, not authorization. Inspect an own DATA method without
 * executing accessors or Proxy traps. The original Tx's one shared clock
 * history owns denial; restoring a method never clears that failure. */
export function currentDatabaseQuery(tx:PublicationTx,expected?:PublicationTx["query"]):PublicationTx["query"] {
 if(databaseClockHistoryFailed(tx))throw new Error("current query unavailable");
 const deny=():never=>{observeDatabaseClockBatch(tx,[]);throw new Error("current query unavailable");};
 if(IS_PROXY(tx))return deny();
 const descriptor=Object.getOwnPropertyDescriptor(tx,"query");
 if(!descriptor||!Object.hasOwn(descriptor,"value")||typeof descriptor.value!=="function"
  ||IS_PROXY(descriptor.value)||(expected!==undefined&&descriptor.value!==expected))return deny();
 return descriptor.value as PublicationTx["query"];
}

export const CURRENT_DATABASE_CLOCK_SQL="SELECT clock_timestamp()::text AS current_database_time";
export async function readCurrentDatabaseClock(tx:PublicationTx,observations:readonly string[]):Promise<string|null>{
 let query:PublicationTx["query"];
 try{query=currentDatabaseQuery(tx);}catch{return null;}
 return readCurrentDatabaseClockWithQuery(query,observations,tx);
}
/** Original receiver/method is supplied separately; history still binds the
 * actual original Tx object, never a proxy or a query-function identity. */
export async function readCurrentDatabaseClockWithQuery(query:PublicationTx["query"],observations:readonly string[],tx:PublicationTx):Promise<string|null>{
 let original:PublicationTx["query"];
 try{original=currentDatabaseQuery(tx);}catch{return null;}
 if(typeof query!=="function"||IS_PROXY(query)){observeDatabaseClockBatch(tx,[]);return null;}
 const captured=[...observations];
 try{currentDatabaseQuery(tx,original);}catch{return null;}
 // Retain the existing internal captured/bound-query ABI. It supplies no
 // authority; actual original Tx DATA custody and shared failure are checked
 // on both sides of the awaited invocation. Never read .bind/.call/.apply.
 const rows=await APPLY(query,tx,[CURRENT_DATABASE_CLOCK_SQL]) as {current_database_time:string}[];
 try{currentDatabaseQuery(tx,original);}catch{return null;}
 const value=rows[0]?.current_database_time;
 if(rows.length!==1){observeDatabaseClockBatch(tx,[]);return null;}
 if(!observeDatabaseClockBatch(tx,[value]))return null;
 const now=databaseTimestampMicros(value);
 if(now===null||captured.some(v=>{const at=databaseTimestampMicros(v);return at===null||at>now;}))return null;
 try{currentDatabaseQuery(tx,original);}catch{return null;}
 return databaseTimestampISO(value);
}
