import assert from 'node:assert/strict';
import test from 'node:test';
import {createPersonalReplySource,type PersonalReplyView} from './personal-reply-source.ts';

const id=(n:number)=>`10000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
function view(direction:'outbound'|'return'='outbound'):PersonalReplyView{return {tenantId:id(1),requestId:id(2),personId:id(3),direction,
 occurrenceId:id(4),controllerIncarnation:id(5),controlRevision:3,requestVersion:8,occurrenceRevision:2,inputVersion:12,progressVersion:1,
 publicationRevision:2,requiredAfter:'2026-10-19 02:00:00.123456+00',answer:null,actions:['yes','no']};}
const response=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
function fixture(){
 let ward:string|null=id(1),generation:string|null='session-A',token:string|null='csrf',command=10;
 const lifecycle=new AbortController(),calls:{url:string;init:RequestInit}[]=[],queue:(Response|Error|(()=>Promise<Response>))[]=[];
 const source=createPersonalReplySource({currentWard:()=>ward,currentSessionGeneration:()=>generation,lifecycleSignal:lifecycle.signal,
  csrf:async()=>token,newCommandId:()=>id(command++),fetcher:async(input,init)=>{
   calls.push({url:String(input),init:init!});const result=queue.shift();
   if(result instanceof Error)throw result;if(typeof result==='function')return result();if(!result)throw new Error('No synthetic response');return result;
  }});
 async function load(v=view()){
  queue.push(response({kind:'ready',view:v}));const loaded=await source.load(v);assert.equal(loaded.kind,'ready');
  if(loaded.kind!=='ready')throw new Error('expected ready');return loaded.view;
 }
 function applied(v=view(),commandId=id(10),replay=false){
  const target={requestId:v.requestId,personId:v.personId,direction:v.direction,controllerIncarnation:v.controllerIncarnation};
  return replay?{family:'already_applied',...target,commandId,committedVersion:90}:{family:'committed',commandId,...target,target,
   committedVersion:90,controlRevision:v.controlRevision+1,occurrenceId:v.occurrenceId,inputVersion:v.inputVersion+1,outboxId:id(40)};
 }
 return {source,calls,queue,load,applied,lifecycle,setWard:(w:string|null)=>{ward=w;},setSession:(s:string|null)=>{generation=s;},setToken:(t:string|null)=>{token=t;}};
}
test('personal command uses original person/leg/request version, same-origin CSRF and no broad party selector',async()=>{
 const f=fixture(),v=await f.load();f.queue.push(response(f.applied(v),201));
 assert.deepEqual(await f.source.reply(v,'yes'),{kind:'recorded',replay:false});
 const sent=f.calls[1]!,body=JSON.parse(String(sent.init.body));
 assert.equal(sent.url,`/v1/demand/requests/${id(2)}/people/${id(3)}/legs/outbound/control/reply`);
 assert.equal(body.expected_version,8);assert.equal(body.tenant_context,id(1));assert.equal(body.payload.person_id,id(3));assert.equal(body.payload.direction,'outbound');
 assert.equal(body.payload.controller_incarnation,id(5));assert.equal(Object.keys(body.payload).length,10);
 assert.equal(sent.init.credentials,'same-origin');assert.equal(sent.init.cache,'no-store');assert.equal(sent.init.redirect,'error');
 assert.equal((sent.init.headers as Record<string,string>)['x-seats-csrf'],'csrf');
 assert.deepEqual(await f.source.reply(v,'no'),{kind:'denied'});
});
test('return reply preserves return selection while the outbound view remains a different target',async()=>{
 const f=fixture(),v=await f.load(view('return'));f.queue.push(response(f.applied(v)));
 assert.deepEqual(await f.source.reply(v,'no'),{kind:'recorded',replay:false});
 assert.match(f.calls[1]!.url,/\/legs\/return\/control\/reply$/);assert.equal(JSON.parse(String(f.calls[1]!.init.body)).payload.direction,'return');
});
test('unknown commit retry keeps exact command ID, payload and original request version',async()=>{
 // what_bug_this_catches: generic tenant-stream conflict retries rewrite request CAS or issue a new command after a lost reply.
 const f=fixture(),v=await f.load();f.queue.push(new Error('reply lost'));
 assert.deepEqual(await f.source.reply(v,'yes'),{kind:'uncertain'});const sent=f.calls[1]!.init.body;
 assert.deepEqual(await f.source.reply(v,'no'),{kind:'uncertain'});assert.equal(f.calls.length,2);
 f.queue.push(response(f.applied(v,id(10),true)));
 assert.deepEqual(await f.source.retry(),{kind:'recorded',replay:true});assert.equal(f.calls[2]!.init.body,sent);
 assert.equal(f.source.hasUncertainIntent(),false);
});
test('request conflict triggers refresh without automatic version replacement or new command',async()=>{
 const f=fixture(),v=await f.load();f.queue.push(response({family:'version_conflict',field:'request_version',currentVersion:9,
  target:{requestId:v.requestId,personId:v.personId,direction:v.direction,controllerIncarnation:v.controllerIncarnation}},409));
 assert.deepEqual(await f.source.reply(v,'yes'),{kind:'conflict'});assert.equal(f.calls.length,2);assert.equal(f.source.hasUncertainIntent(),false);
 assert.deepEqual(await f.source.reply(v,'yes'),{kind:'denied'});
});
test('foreign success and malformed server errors retain uncertainty instead of showing confirmation',async()=>{
 const f=fixture(),v=await f.load();f.queue.push(response({...f.applied(v),personId:id(99)}));
 assert.deepEqual(await f.source.reply(v,'yes'),{kind:'uncertain'});
 f.queue.push(response({family:'temporarily_unavailable'},503));assert.deepEqual(await f.source.retry(),{kind:'uncertain'});
});
test('foreign version conflict cannot dispose the original uncertain command',async()=>{
 const f=fixture(),v=await f.load();f.queue.push(response({family:'version_conflict',field:'request_version',currentVersion:9,
  target:{requestId:id(99),personId:v.personId,direction:v.direction,controllerIncarnation:v.controllerIncarnation}},409));
 assert.deepEqual(await f.source.reply(v,'yes'),{kind:'uncertain'});assert.equal(f.source.hasUncertainIntent(),true);
});
test('copied or edited views cannot become a source-issued command target',async()=>{
 const f=fixture(),v=await f.load();assert.ok(Object.isFrozen(v));assert.ok(Object.isFrozen(v.actions));
 assert.deepEqual(await f.source.reply({...v,personId:id(99)},'yes'),{kind:'denied'});assert.equal(f.calls.length,1);
 assert.deepEqual(await f.source.reply({...v},'yes'),{kind:'denied'});
});
test('server presentation actions do not permit an unlisted choice',async()=>{
 const f=fixture(),v=await f.load({...view(),actions:['yes']});assert.deepEqual(await f.source.reply(v,'no'),{kind:'denied'});assert.equal(f.calls.length,1);
});
test('session and ward changes erase retry eligibility and reject old private responses',async()=>{
 const f=fixture(),v=await f.load();f.queue.push(new Error('reply lost'));await f.source.reply(v,'yes');f.setWard(id(90));
 assert.deepEqual(await f.source.retry(),{kind:'denied'});assert.equal(f.calls.length,2);assert.equal(f.source.hasUncertainIntent(),false);
 const g=fixture(),old=await g.load();g.setSession('session-B');assert.deepEqual(await g.source.reply(old,'yes'),{kind:'denied'});
});
test('clear during an in-flight read fences its late private view',async()=>{
 const f=fixture();let finish!:(r:Response)=>void;f.queue.push(()=>new Promise(resolve=>{finish=resolve;}));
 const loaded=f.source.load(view());f.source.clear();finish(response({kind:'ready',view:view()}));assert.deepEqual(await loaded,{kind:'denied'});
});
test('CSRF unavailable before send is unavailable; after uncertain send it keeps the same retry',async()=>{
 const f=fixture(),v=await f.load();f.setToken(null);assert.deepEqual(await f.source.reply(v,'yes'),{kind:'unavailable'});assert.equal(f.calls.length,1);
 const g=fixture(),other=await g.load();g.queue.push(new Error('lost'));await g.source.reply(other,'yes');g.setToken(null);
 assert.deepEqual(await g.source.retry(),{kind:'uncertain'});assert.equal(g.calls.length,2);
});
test('session changes while decoding a response never publish committed state',async()=>{
 const f=fixture(),v=await f.load();const r=response(f.applied(v));r.json=async()=>{f.setSession('new');return f.applied(v);};f.queue.push(r);
 assert.deepEqual(await f.source.reply(v,'yes'),{kind:'denied'});
});
test('closed read shape rejects another person, another direction and hidden widening fields',async()=>{
 for(const patch of [{personId:id(90)},{direction:'return'},{tenantId:id(90)},{allowed:true},{requiredAfter:'2026-02-30T00:00:00Z'},{actions:['yes','yes']}]){
  const f=fixture();f.queue.push(response({kind:'ready',view:{...view(),...patch}}));assert.deepEqual(await f.source.load(view()),{kind:'unavailable'});
 }
});
test('an aborted lifecycle cannot read or retry private control data',async()=>{
 const f=fixture();f.lifecycle.abort();assert.deepEqual(await f.source.load(view()),{kind:'denied'});assert.equal(f.calls.length,0);
});
