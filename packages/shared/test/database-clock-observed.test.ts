import test from "node:test";
import assert from "node:assert/strict";
import {observeDatabaseClockBatch,observeActualDatabaseClockBatch,observedDatabaseClockMicros,databaseTimestampMicros,databaseClockHistoryFailed} from "../src/database-clock.ts";

const first="2026-10-18T02:00:00.123456Z",later="2026-10-18T02:00:00.123457Z";

test("worker floor reads only the exact original transaction history",()=>{
 const query=()=>{},original={query};
 assert.equal(observedDatabaseClockMicros(original),null);
 assert.equal(observeDatabaseClockBatch(original,[first]),true);
 assert.equal(observedDatabaseClockMicros(original),databaseTimestampMicros(first));
 assert.equal(observedDatabaseClockMicros({...original}),null);
 assert.equal(observedDatabaseClockMicros(new Proxy(original,{})),null);
});

test("reading a worker floor neither samples nor invokes the transaction query",()=>{
 let reads=0;const original=Object.defineProperty({},"query",{get(){reads++;throw Error("must not read");}});
 assert.equal(observedDatabaseClockMicros(original),null);
 assert.equal(observeActualDatabaseClockBatch(original,[first]),true);
 for(let i=0;i<3;i++)assert.equal(observedDatabaseClockMicros(original),databaseTimestampMicros(first));
 assert.equal(reads,0);
});

test("fresh clock aliases share the maximum across consumers, without truncating microseconds",()=>{
 const original={};
 assert.equal(observeDatabaseClockBatch(original,[later,first]),true);
 assert.equal(observedDatabaseClockMicros(original),databaseTimestampMicros(later));
 assert.equal(observeActualDatabaseClockBatch(original,[first]),false,"a getter cannot lower the next source clock bound");
 assert.equal(observedDatabaseClockMicros(original),null);
});

test("lease and proof consumers cannot recover a poisoned floor by reading it or observing a future time",()=>{
 const original={};
 assert.equal(observeActualDatabaseClockBatch(original,[first]),true);
 assert.equal(observeDatabaseClockBatch(original,[]),false);
 assert.equal(observedDatabaseClockMicros(original),null);
 assert.equal(observeActualDatabaseClockBatch(original,[later]),false);
 assert.equal(observedDatabaseClockMicros(original),null);
 const separate={};assert.equal(observeDatabaseClockBatch(separate,[later]),true);
 assert.equal(observedDatabaseClockMicros(separate),databaseTimestampMicros(later));
 assert.equal(observedDatabaseClockMicros(original),null);
});

test("read-only failure predicate distinguishes unseen from poisoned without sampling or query access",()=>{
 // what_bug_this_catches: consumers either block first real SQL or reopen a failed original Tx because floor getter returns null for both.
 let getters=0;const original=Object.defineProperty({},"query",{get(){getters++;throw Error("query must stay untouched");}});
 assert.equal(databaseClockHistoryFailed(original),false);assert.equal(observedDatabaseClockMicros(original),null);
 assert.equal(observeActualDatabaseClockBatch(original,[first]),true);assert.equal(databaseClockHistoryFailed(original),false);
 assert.equal(observeActualDatabaseClockBatch(original,[]),false);
 for(let i=0;i<3;i++)assert.equal(databaseClockHistoryFailed(original),true);
 assert.equal(observeActualDatabaseClockBatch(original,[later]),false);
 assert.equal(databaseClockHistoryFailed({}),false);assert.equal(databaseClockHistoryFailed(original),true);assert.equal(getters,0);
});
