import assert from 'node:assert/strict';
import test from 'node:test';
import type {PublicationTx} from '../../../../packages/domain/dispatch/src/publication-sql.ts';
import {databaseClockHistoryFailed,observeDatabaseClockBatch,observedDatabaseClockMicros} from '../../../../packages/shared/src/database-clock.ts';
import {currentPublishedQuery} from './current-published-eligibility.ts';
import {readCurrentDatabaseClock,readCurrentDatabaseClockWithQuery} from './current-database-clock.ts';
const at='2026-10-20T12:00:00.000001Z';
const tx=():PublicationTx=>({async query<T extends Record<string,unknown>>(){return [{current_database_time:at}] as unknown as T[];}});

test('query custody returns only the actual own DATA method and does not initialize a clock or grant',()=>{
 const t=tx(),q=t.query;assert.equal(currentPublishedQuery(t),q);assert.equal(currentPublishedQuery(t,q),q);
 assert.equal(observedDatabaseClockMicros(t),null);assert.equal(databaseClockHistoryFailed(t),false);
});

for(const mode of ['accessor','inherited','replacement','proxy-method','proxy-tx'] as const)test(`query ${mode} denial executes no getter/trap and poisons only shared original history`,async()=>{
 // what_bug_this_catches: accessing tx.query to test identity executes hostile
 // getters; restoring a method can otherwise resurrect a denied same-Tx read.
 const t=tx(),q=t.query;let traps=0;let candidate=t;
 if(mode==='accessor')Object.defineProperty(t,'query',{configurable:true,get(){traps++;return q;}});
 if(mode==='inherited'){delete (t as Partial<PublicationTx>).query;Object.setPrototypeOf(t,{query:q});}
 if(mode==='replacement')t.query=async()=>{traps++;return [];};
 if(mode==='proxy-method')t.query=new Proxy(q,{apply(){traps++;return Promise.resolve([]);},get(){traps++;return undefined;}});
 if(mode==='proxy-tx')candidate=new Proxy(t,{get(){traps++;return q;},getOwnPropertyDescriptor(){traps++;return {value:q,configurable:true};}});
 assert.throws(()=>currentPublishedQuery(candidate,q));assert.equal(traps,0);assert.equal(databaseClockHistoryFailed(candidate),true);
 if(mode!=='proxy-tx'){
  Object.setPrototypeOf(t,Object.prototype);Object.defineProperty(t,'query',{value:q,writable:true,configurable:true});
  assert.throws(()=>currentPublishedQuery(t,q));assert.equal(await readCurrentDatabaseClock(t,[]),null);
  assert.equal(observeDatabaseClockBatch(t,[at]),false);assert.equal(traps,0);
 }
 const independent=tx();assert.equal(currentPublishedQuery(independent),independent.query);
});

test('clock rejects query accessors and function proxies before invocation',async()=>{
 for(const mode of ['accessor','proxy'] as const){const t=tx(),q=t.query;let invoked=0;
  if(mode==='accessor')Object.defineProperty(t,'query',{get(){invoked++;return q;}});
  else t.query=new Proxy(q,{apply(){invoked++;return Promise.resolve([]);}});
  assert.equal(await readCurrentDatabaseClock(t,[]),null);assert.equal(invoked,0);assert.equal(databaseClockHistoryFailed(t),true);
 }
});

for(const mode of ['replace','accessor','shared-poison'] as const)test(`clock ${mode} during awaited original query cannot return a fresh clock or recover`,async()=>{
 // what_bug_this_catches: clock returns a plausible timestamp even after the
 // original own method/canonical shared history was denied across its await.
 let release!:()=>void;let called!:()=>void;let queries=0,getters=0;
 const reached=new Promise<void>(resolve=>called=resolve),pause=new Promise<void>(resolve=>release=resolve);
 const t:PublicationTx={async query<T extends Record<string,unknown>>(){assert.equal(this,t);queries++;called();await pause;return [{current_database_time:at}] as unknown as T[];}};
 const q=t.query,pending=readCurrentDatabaseClock(t,[]);await reached;
 if(mode==='replace')t.query=async()=>{queries++;return [];};
 if(mode==='accessor')Object.defineProperty(t,'query',{configurable:true,get(){getters++;return q;}});
 if(mode==='shared-poison')observeDatabaseClockBatch(t,[]);
 release();assert.equal(await pending,null);assert.equal(queries,1);assert.equal(getters,0);
 Object.defineProperty(t,'query',{value:q,writable:true,configurable:true});
 assert.equal(await readCurrentDatabaseClock(t,[]),null);assert.equal(queries,1);assert.equal(databaseClockHistoryFailed(t),true);
});

test('existing captured query ABI uses intrinsic invocation without touching call/apply/bind properties',async()=>{
 const t=tx(),q=t.query;let traps=0;
 for(const name of ['call','apply','bind'])Object.defineProperty(q,name,{get(){traps++;throw Error('method getter');}});
 assert.equal(await readCurrentDatabaseClockWithQuery(q,[],t),at);assert.equal(traps,0);
});
