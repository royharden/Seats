/** what_bug_this_catches: unrelated or wrong-version commit receipts must not
 * resolve a captured event intent. Create's backend contract is specifically0->1,
 * not every safe N->N+1. Consumer-only synthetic tests; backend never imported. */
import assert from 'node:assert/strict';
import test from 'node:test';
import {createEventSource,type EventCommandInput,type EventDraft} from './event-source.ts';
const id=(n:number)=>`b5000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const draft=():EventDraft=>({label:'Synthetic event',localDate:'2026-10-30',startLocal:'10:00',timezone:'America/New_York',durationMinutes:60,destination:{label:'Hall',placeId:'synthetic-hall',revision:1},deadlines:{requestOpensAt:'2026-10-29T14:00:00Z',confirmationClosesAt:'2026-10-30T12:00:00Z',publishAt:'2026-10-30T13:00:00Z',requestClosesAt:'2026-10-30T13:30:00Z'},driverOfferWindow:{opensAt:'2026-10-29T14:00:00Z',closesAt:'2026-10-30T12:00:00Z'},insertionWindow:null});
function command(action:'create'|'revise'|'cancel'):EventCommandInput{return action==='cancel'?{action,occurrenceId:id(2)}:{action,...(action==='revise'?{occurrenceId:id(2)}:{}),draft:draft(),audiencePersonIds:[id(3)],previewDigest:'a'.repeat(64)} as EventCommandInput;}
function deferred<T>(){let resolve!:(v:T)=>void;const promise=new Promise<T>(r=>{resolve=r;});return {promise,resolve};}
function harness(reply:()=>Promise<Response>,csrf:()=>Promise<string|null>=async()=>'synthetic-csrf'){
 const sent:string[]=[];let keys=0;const lifecycle=new AbortController(),started=deferred<void>();
 const h={reply};const source=createEventSource({currentWard:()=>id(1),currentSessionGeneration:()=>'synthetic-generation',lifecycleSignal:lifecycle.signal,csrf:async signal=>{assert.equal(signal,lifecycle.signal);return csrf();},newCommandId:()=>{keys++;return id(9);},fetcher:async(url,init)=>{
  assert.ok(url==='/v1/calendar/events'||url==='/v1/calendar/events/preview');assert.equal(init?.method,'POST');assert.equal(init?.credentials,'same-origin');assert.equal(init?.cache,'no-store');assert.equal(init?.redirect,'error');assert.equal(init?.signal,lifecycle.signal);const headers=new Headers(init?.headers);assert.equal(headers.get('x-seats-ward'),id(1));assert.equal(headers.get('x-seats-csrf'),'synthetic-csrf');sent.push(String(init?.body));started.resolve();return h.reply();
 }});return {source,sent,started:started.promise,keys:()=>keys,setReply(next:()=>Promise<Response>){h.reply=next;}};
}
const receipt=(family:string,occurrenceId:string,committedVersion:unknown)=>Response.json({family,occurrenceId,committedVersion});
for(const action of ['create','revise','cancel'] as const)for(const family of ['committed','already_applied'])for(const flaw of action==='create'?['version']:['target','version'])test(`${action} ${family} wrong ${flaw} stays uncertain; original-key retry resolves`,async()=>{
 const input=command(action),version=action==='create'?0:7;const h=harness(async()=>receipt(family,flaw==='target'?id(8):id(2),flaw==='version'?9:version+1));
 assert.deepEqual(await h.source.command(input,version),{kind:'uncertain'});assert.equal(h.source.hasUncertainIntent(),true);assert.equal(h.sent.length,1);
 const retarget=structuredClone(input);if(retarget.action==='create')retarget.draft.label='retargeted';else retarget.occurrenceId=id(8);
 assert.deepEqual(await h.source.command(retarget,version),{kind:'refused',family:'resolve_previous_event'});assert.equal(h.sent.length,1);
 h.setReply(async()=>receipt('already_applied',action==='create'?id(4):id(2),version+1));assert.deepEqual(await h.source.command(structuredClone(input),version),{kind:'success',value:{occurrenceId:action==='create'?id(4):id(2),revision:version+1}});assert.equal(h.source.hasUncertainIntent(),false);assert.equal(h.sent.length,2);assert.equal(h.sent[0],h.sent[1]);assert.equal(h.keys(),1);
 const body=JSON.parse(h.sent[0]!);assert.deepEqual(body,{command_id:id(9),tenant_context:id(1),expected_version:version,payload:input});
});
for(const action of ['create','revise','cancel'] as const)for(const family of ['committed','already_applied'])test(`${action} valid ${family} captured contract receipt`,async()=>{const version=action==='create'?0:7,target=action==='create'?id(4):id(2),h=harness(async()=>receipt(family,target,version+1));assert.deepEqual(await h.source.command(command(action),version),{kind:'success',value:{occurrenceId:target,revision:version+1}});assert.equal(h.source.hasUncertainIntent(),false);});
for(const action of ['revise','cancel'] as const)for(const family of ['committed','already_applied'])test(`${action} ${family} MAX_SAFE-1 -> MAX_SAFE`,async()=>{const h=harness(async()=>receipt(family,id(2),Number.MAX_SAFE_INTEGER));assert.deepEqual(await h.source.command(command(action),Number.MAX_SAFE_INTEGER-1),{kind:'success',value:{occurrenceId:id(2),revision:Number.MAX_SAFE_INTEGER}});});
const invalid:[string,unknown,unknown][]=[['overflow',Number.MAX_SAFE_INTEGER,Number.MAX_SAFE_INTEGER+1],['string expected','7',8],['NaN expected',NaN,8],['infinite expected',Infinity,8],['fraction expected',7.5,8.5],['negative expected',-1,1],['string receipt',7,'8'],['NaN receipt',7,NaN],['fraction receipt',7,8.5],['negative receipt',7,-8]];
for(const [label,expected,returned] of invalid)test(`${label} cannot resolve captured cancel receipt`,async()=>{const h=harness(async()=>receipt('committed',id(2),returned));assert.deepEqual(await h.source.command(command('cancel'),expected as number),{kind:'uncertain'});assert.equal(h.source.hasUncertainIntent(),true);assert.equal(h.sent.length,1);});
for(const family of ['committed','already_applied'])test(`create nonzero expected cannot accept arithmetic-only ${family} receipt`,async()=>{
 // Static backend contract: absent-current revision0 checked before create; receipt revision1.
 const h=harness(async()=>receipt(family,id(4),9));assert.deepEqual(await h.source.command(command('create'),8),{kind:'uncertain'});assert.equal(h.source.hasUncertainIntent(),true);assert.equal(h.sent.length,1);
});
for(const action of ['create','revise','cancel'] as const)for(const phase of ['CSRF','fetch'] as const)test(`${action} mutation during ${phase} cannot change receipt validation target`,async()=>{
 const input=command(action),original=structuredClone(input),version=action==='create'?0:7,csrf=deferred<string|null>(),response=deferred<Response>();
 const h=harness(()=>response.promise,()=>csrf.promise);const pending=h.source.command(input,version);
 const mutate=()=>{const raw=input as unknown as Record<string,unknown>;raw.action=action==='create'?'revise':'create';raw.occurrenceId=id(8);if('draft' in input){input.draft.destination.label='MUTATED';input.draft.deadlines.publishAt='MUTATED';}};
 if(phase==='CSRF')mutate();csrf.resolve('synthetic-csrf');if(phase==='fetch'){await h.started;mutate();}
 if(action==='create'){response.resolve(receipt('committed',id(4),1));assert.deepEqual(await pending,{kind:'success',value:{occurrenceId:id(4),revision:1}});}
 else{response.resolve(receipt('committed',id(8),8));assert.deepEqual(await pending,{kind:'uncertain'});assert.equal(h.source.hasUncertainIntent(),true);h.setReply(async()=>receipt('already_applied',id(2),8));assert.equal((await h.source.command(original,version)).kind,'success');assert.equal(h.sent[0],h.sent[1]);}
 assert.deepEqual(JSON.parse(h.sent[0]!).payload,original);assert.equal(h.keys(),1);
});
test('valid preview stays separate from mutation receipts',async()=>{const value={family:'preview',digest:'a'.repeat(64),draft:draft(),clocks:[],tuple:{startsAt:'2026-10-30T14:00:00Z',endsAt:'2026-10-30T15:00:00Z',timezone:'America/New_York'}};const h=harness(async()=>Response.json(value));assert.equal((await h.source.preview({draft:draft(),audiencePersonIds:[id(3)]})).kind,'success');assert.equal(h.source.hasUncertainIntent(),false);});
test('pending CSRF prevents overlapping command/preview; missing CSRF prevents dispatch',async()=>{const gate=deferred<string|null>(),h=harness(async()=>receipt('committed',id(2),8),()=>gate.promise);const first=h.source.command(command('cancel'),7);assert.deepEqual(await h.source.command(command('cancel'),7),{kind:'pending'});assert.deepEqual(await h.source.preview({draft:draft(),audiencePersonIds:[id(3)]}),{kind:'pending'});assert.equal(h.sent.length,0);gate.resolve('synthetic-csrf');assert.equal((await first).kind,'success');const missing=harness(async()=>{throw Error('must not send');},async()=>null);assert.deepEqual(await missing.source.command(command('cancel'),7),{kind:'refused',family:'csrf_unavailable'});assert.equal(missing.sent.length,0);assert.equal(missing.source.hasUncertainIntent(),false);});
