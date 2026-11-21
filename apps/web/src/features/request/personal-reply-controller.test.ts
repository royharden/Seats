import assert from 'node:assert/strict';
import test from 'node:test';
import {createPersonalReplyController,type PersonalReplyPanelState} from './personal-reply-controller.ts';
import type {PersonalReplySource,PersonalReplyView,PersonalReplyWrite,PersonalReplyLoad} from './personal-reply-source.ts';
const key={requestId:'request',personId:'person',direction:'outbound' as const};
const view:PersonalReplyView={...key,actions:['yes','no'],tenantId:'tenant',occurrenceId:'occurrence',controllerIncarnation:'incarnation',
 controlRevision:2,requestVersion:4,occurrenceRevision:2,inputVersion:3,progressVersion:1,publicationRevision:1,
 requiredAfter:'2026-10-19T02:00:00.000001Z',answer:null};
function fixture(){
 let uncertain=false,clears=0,loads=0,replies=0,retries=0;
 const states:PersonalReplyPanelState[]=[],readQueue:(PersonalReplyLoad|Promise<PersonalReplyLoad>)[]=[],writeQueue:(PersonalReplyWrite|Promise<PersonalReplyWrite>)[]=[];
 const source:PersonalReplySource={clear(){clears++;uncertain=false;},hasUncertainIntent:()=>uncertain,
  async load(selection){loads++;return await(readQueue.shift()??{kind:'ready',view:{...view,...selection}});},
  async reply(){replies++;const r=await(writeQueue.shift()??{kind:'recorded',replay:false});uncertain=r.kind==='uncertain';return r;},
  async retry(){retries++;const r=await(writeQueue.shift()??{kind:'recorded',replay:true});uncertain=r.kind==='uncertain';return r;}};
 const controller=createPersonalReplyController(source,s=>states.push(s));
 return {controller,states,readQueue,writeQueue,setUncertain:(value:boolean)=>{uncertain=value;},counts:()=>({clears,loads,replies,retries})};
}
test('controller refreshes current state after a recorded reply without retaining the old view',async()=>{
 const f=fixture();await f.controller.open(key);await f.controller.reply('yes');
 assert.equal(f.counts().loads,2);assert.equal(f.controller.state.command,'recorded');
 assert.ok(f.states.some(s=>s.kind==='unavailable'&&s.command==='pending'));
});
test('uncertain command exposes retry and blocks refresh, navigation and opposite answer',async()=>{
 const f=fixture();await f.controller.open(key);f.writeQueue.push({kind:'uncertain'});await f.controller.reply('yes');
 await f.controller.refresh();await f.controller.open({...key,direction:'return'});await f.controller.reply('no');
 assert.deepEqual(f.counts(),{clears:1,loads:1,replies:1,retries:0});assert.deepEqual(f.controller.state,{kind:'unavailable',command:'uncertain'});
 await f.controller.retry();assert.equal(f.counts().retries,1);assert.equal(f.counts().loads,2);assert.equal(f.controller.state.command,'recorded');
});
test('clear during in-flight write fences a late confirmation and clears private state',async()=>{
 const f=fixture();await f.controller.open(key);let finish!:(r:PersonalReplyWrite)=>void;f.writeQueue.push(new Promise(resolve=>{finish=resolve;}));
 const work=f.controller.reply('yes');f.controller.clear();finish({kind:'recorded',replay:false});await work;
 assert.deepEqual(f.controller.state,{kind:'denied',command:'idle'});assert.equal(f.counts().loads,1);
});
test('late old-target read cannot overwrite a newer return selection',async()=>{
 const f=fixture();let finish!:(r:PersonalReplyLoad)=>void;f.readQueue.push(new Promise(resolve=>{finish=resolve;}));
 const old=f.controller.open(key);await f.controller.open({...key,direction:'return'});const selected=f.controller.state;
 finish({kind:'ready',view});await old;assert.equal(f.controller.state,selected);
});
test('dispose suppresses late reads and all later actions',async()=>{
 const f=fixture();let finish!:(r:PersonalReplyLoad)=>void;f.readQueue.push(new Promise(resolve=>{finish=resolve;}));
 const old=f.controller.open(key);const before=f.states.length;f.controller.dispose();finish({kind:'ready',view});await old;
 await f.controller.open(key);await f.controller.reply('yes');await f.controller.retry();assert.equal(f.states.length,before);assert.equal(f.counts().replies,0);
});
test('denied reply erases the target without another private load',async()=>{
 const f=fixture();await f.controller.open(key);f.writeQueue.push({kind:'denied'});await f.controller.reply('yes');
 assert.deepEqual(f.controller.state,{kind:'denied',command:'idle'});assert.equal(f.counts().loads,1);
});

function deferred<T>(){
 let resolve!:(value:T)=>void,reject!:(error:Error)=>void;
 const promise=new Promise<T>((yes,no)=>{resolve=yes;reject=no;});
 return {promise,resolve,reject};
}

// Regression: a rejected current load previously escaped and stranded the panel loading.
test('rejected current read becomes unavailable and a later refresh recovers',async()=>{
 const f=fixture(),read=deferred<PersonalReplyLoad>();f.readQueue.push(read.promise);
 const work=f.controller.open(key);read.reject(new Error('private read failure'));await work;
 assert.deepEqual(f.controller.state,{kind:'unavailable',command:'idle'});
 await f.controller.refresh();assert.equal(f.controller.state.kind,'ready');assert.equal(f.counts().loads,2);
});

test('failed refresh removes the previously visible view',async()=>{
 const f=fixture();await f.controller.open(key);const read=deferred<PersonalReplyLoad>();f.readQueue.push(read.promise);
 const work=f.controller.refresh();read.reject(new Error('private refresh failure'));await work;
 assert.deepEqual(f.controller.state,{kind:'unavailable',command:'idle'});
 assert.ok(!JSON.stringify(f.controller.state).includes('person'));
});

for(const boundary of ['new selection','clear','dispose'] as const){
 test(`rejected old read cannot publish after ${boundary}`,async()=>{
  const f=fixture(),read=deferred<PersonalReplyLoad>();f.readQueue.push(read.promise);
  const work=f.controller.open(key);
  if(boundary==='new selection')await f.controller.open({...key,direction:'return'});
  else if(boundary==='clear')f.controller.clear();else f.controller.dispose();
  const state=f.controller.state,count=f.states.length;read.reject(new Error('late private failure'));await work;
  assert.equal(f.controller.state,state);assert.equal(f.states.length,count);
 });
}

// Regression: a rejected write previously stranded command=pending, blocking recovery.
test('rejected reply without source uncertainty recovers without another send',async()=>{
 const f=fixture();await f.controller.open(key);const write=deferred<PersonalReplyWrite>();f.writeQueue.push(write.promise);
 const work=f.controller.reply('yes');write.reject(new Error('write unavailable'));await work;
 assert.equal(f.controller.state.kind,'ready');assert.equal(f.controller.state.command,'unavailable');
 assert.deepEqual(f.counts(),{clears:1,loads:2,replies:1,retries:0});
 await f.controller.retry();assert.equal(f.counts().retries,0);
});

test('rejected reply with source-owned uncertainty preserves intent until explicit retry',async()=>{
 const f=fixture();await f.controller.open(key);const write=deferred<PersonalReplyWrite>();f.writeQueue.push(write.promise);
 const work=f.controller.reply('yes');f.setUncertain(true);write.reject(new Error('unknown send result'));await work;
 assert.deepEqual(f.controller.state,{kind:'unavailable',command:'uncertain'});
 await f.controller.refresh();await f.controller.open({...key,direction:'return'});await f.controller.reply('no');
 assert.deepEqual(f.counts(),{clears:1,loads:1,replies:1,retries:0});
 await f.controller.retry();assert.equal(f.counts().retries,1);assert.equal(f.controller.state.command,'recorded');
});

test('rejected explicit retry preserves uncertainty and permits another explicit retry only',async()=>{
 const f=fixture();await f.controller.open(key);f.writeQueue.push({kind:'uncertain'});await f.controller.reply('yes');
 const write=deferred<PersonalReplyWrite>();f.writeQueue.push(write.promise);
 const work=f.controller.retry();await f.controller.retry();assert.equal(f.counts().retries,1);
 write.reject(new Error('retry unavailable'));await work;
 assert.deepEqual(f.controller.state,{kind:'unavailable',command:'uncertain'});
 await f.controller.refresh();await f.controller.open({...key,direction:'return'});await f.controller.reply('no');
 assert.deepEqual(f.counts(),{clears:1,loads:1,replies:1,retries:1});
 await f.controller.retry();assert.equal(f.counts().retries,2);assert.equal(f.controller.state.command,'recorded');
});

for(const boundary of ['new selection','clear','dispose'] as const){
 for(const operation of ['reply','retry'] as const){
  test(`rejected old ${operation} cannot publish after ${boundary}`,async()=>{
   const f=fixture();await f.controller.open(key);
   if(operation==='retry'){f.writeQueue.push({kind:'uncertain'});await f.controller.reply('yes');}
   const write=deferred<PersonalReplyWrite>();f.writeQueue.push(write.promise);
   const work=operation==='reply'?f.controller.reply('yes'):f.controller.retry();
   if(boundary==='dispose')f.controller.dispose();else{
    f.controller.clear();if(boundary==='new selection')await f.controller.open({...key,direction:'return'});
   }
   const state=f.controller.state,count=f.states.length,counts=f.counts();
   write.reject(new Error('late private write failure'));await work;
   assert.equal(f.controller.state,state);assert.equal(f.states.length,count);assert.deepEqual(f.counts(),counts);
  });
 }
}
