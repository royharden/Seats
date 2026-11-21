/** PostgreSQL/RFC3339 clock ordering without Date.parse's lost microseconds.
 * Reject unsupported precision and invalid calendar/zone fields; never round
 * approved evidence to make it current. Normalized promises remain JS dates. */
export function databaseTimestampMicros(value:unknown):bigint|null {
 if(typeof value!=="string")return null;
 const m=/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}(?::?\d{2})?)$/.exec(value);
 if(!m)return null;
 const [year,month,day,hour,minute,second]=m.slice(1,7).map(Number);
 if(year===undefined||month===undefined||day===undefined||hour===undefined||minute===undefined||second===undefined
  ||year<1||month<1||month>12||day<1||day>31||hour>23||minute>59||second>59)return null;
 const date=new Date(0);date.setUTCFullYear(year,month-1,day);date.setUTCHours(hour,minute,second,0);
 if(date.getUTCFullYear()!==year||date.getUTCMonth()!==month-1||date.getUTCDate()!==day)return null;
 let offset=0;
 if(m[8]!=="Z"){
  const zone=m[8]!.replace(":",""),h=Number(zone.slice(1,3)),minutes=zone.length===3?0:Number(zone.slice(3,5));
  if(h>23||minutes>59)return null;
  offset=(h*60+minutes)*(zone[0]==="+"?1:-1);
 }
 return BigInt(date.getTime()-offset*60000)*1000n+BigInt((m[7]??"").padEnd(6,"0"));
}
/** Preserve legacy millisecond ISO output when exact; retain remaining actual
 * microseconds otherwise, including before the Unix epoch. */
export function databaseTimestampISO(value:unknown):string|null {
 const instant=databaseTimestampMicros(value);if(instant===null)return null;
 let ms=instant/1000n,rest=instant%1000n;if(rest<0){ms--;rest+=1000n;}
 const iso=new Date(Number(ms)).toISOString();
 return rest===0n?iso:iso.slice(0,-1)+String(rest).padStart(3,"0")+"Z";
}

interface History { last:bigint|undefined; failed:boolean }
const histories=new WeakMap<object,History>();
/** One same-module history per actual ORIGINAL Tx, shared by policy, source and
 * final-clock readers and retained across repeated calls. Rows returned by one
 * SQL query are a batch: SQL ORDER BY is not observation order. All clocks must
 * follow the previous batch; the maximum advances the lower bound. No query is
 * read/replaced and no Tx, grant or reset capability is issued by this function. */
export function observeDatabaseClockBatch(tx:object,values:readonly unknown[]):boolean {
 if(!tx||typeof tx!=="object")return false;
 let state=histories.get(tx);if(!state){state={last:undefined,failed:false};histories.set(tx,state);}
 if(state.failed)return false;
 const clocks=values.map(databaseTimestampMicros);
 if(clocks.length===0||clocks.some(v=>v===null||(state.last!==undefined&&v<state.last))){state.failed=true;return false;}
 for(const clock of clocks)if(clock!==null&&(state.last===undefined||clock>state.last))state.last=clock;
 return true;
}


/** Explicit fresh-query ABI; shares the exact original Tx history and sticky
 * failure with the existing observer. No canonical-DATA observer or reset API. */
export const observeActualDatabaseClockBatch = observeDatabaseClockBatch;

/** Read only the genuine shared original-Tx observation bound. No observation,
 * DATA clock, reset, query read or permission is issued. Unseen/copied/poisoned
 * transactions have no usable bound. */
export function observedDatabaseClockMicros(tx:object):bigint|null {
 if(!tx||typeof tx!=="object")return null;
 const state=histories.get(tx);
 return state&&!state.failed?state.last??null:null;
}

/** Read the existing original-Tx failure bit before further protected SQL.
 * Unseen is distinct from failed: this does not sample, initialize, reset,
 * access query properties, or confer authority on the transaction. */
export function databaseClockHistoryFailed(tx:object):boolean {
 return !tx||typeof tx!=="object"||histories.get(tx)?.failed===true;
}
