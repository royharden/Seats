/** what_bug_this_catches: the declared HTTP-success forbidden family was thrown
 * away before the real history guard could release its consumer attempt.
 * Provisional consumer contract only; fake POST never proves server noncommit.
 * Explicit inert fetch/CSRF; no real command/network/DB. */
import assert from 'node:assert/strict';
import test from 'node:test';
import {createPrivacyBlockClient} from '../privacy/block-client.ts';
import {createHistoryHttpService} from './http-service.ts';
import {guardHistoryActivity} from './activity-guard.ts';
const id=(n:number)=>`10000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const attempt=()=>({pairingId:id(2),commandId:id(3)});
const expectedBody={command_id:id(3),tenant_context:id(1),payload:{action:'create',selection_id:id(2),selection_source:'history'}};
function harness(reply:()=>Promise<Response>,csrf:()=>Promise<string>=async()=>'synthetic-csrf'){
 const sent:{path:string;body:unknown;serialized:string}[]=[];let csrfCalls=0;
 const input={tenantId:id(1),csrf:async()=>{csrfCalls++;return csrf();},fetch:async(path:RequestInfo|URL,init?:RequestInit)=>{
  assert.equal(path,'/v1/privacy/blocks');assert.equal(init?.method,'POST');assert.equal(init?.credentials,'same-origin');assert.equal(init?.cache,'no-store');assert.equal(init?.redirect,'error');
  const headers=new Headers(init?.headers);assert.equal(headers.get('x-seats-ward'),id(1));assert.equal(headers.get('x-seats-csrf'),'synthetic-csrf');assert.equal(headers.get('content-type'),'application/json');
  sent.push({path:String(path),body:JSON.parse(String(init?.body)),serialized:String(init?.body)});return reply();
 }};
 const privacy=createPrivacyBlockClient(input),history=createHistoryHttpService({...input,audience:{kind:'driver'}}),guard=guardHistoryActivity(history);
 input.tenantId=id(9);
 return {privacy,history,guard,sent,csrfCalls:()=>csrfCalls};
}
const forbidden=()=>Response.json({family:'forbidden',privatePhone:'PRIVATE-EXTENSION',blockId:'PRIVATE-EXTENSION',durability:'PRIVATE-EXTENSION'});
test('HTTP-success literal forbidden projects only its declared family in real privacy client',async()=>{
 const h=harness(async()=>forbidden());assert.deepEqual(await h.privacy.create(id(3),id(2),'history'),{family:'forbidden'});assert.deepEqual(h.sent[0]!.body,expectedBody);assert.equal(h.csrfCalls(),1);
});
test('real client/history/guard maps declared forbidden to refused and does not retry',async()=>{
 const h=harness(async()=>forbidden());assert.deepEqual(await h.guard.service.block(attempt()),{state:'refused'});assert.equal(h.guard.uncertain(),false);assert.equal(h.guard.hasUncertainIntent(),false);assert.deepEqual(h.sent[0]!.body,expectedBody);
 await h.guard.retry();await Promise.resolve();assert.equal(h.sent.length,1);assert.equal(h.csrfCalls(),1);
});
for(const family of ['committed','already_applied'] as const)test(`valid ${family} retains pending-durable reconciliation`,async()=>{
 const h=harness(async()=>Response.json({family,blockId:id(4),durability:'pending-reconciliation',privateNotes:'PRIVATE'}));
 assert.deepEqual(await h.guard.service.block(attempt()),{state:'pending-durable-reconciliation'});assert.equal(h.guard.hasUncertainIntent(),false);await h.guard.retry();assert.equal(h.sent.length,1);assert.deepEqual(h.sent[0]!.body,expectedBody);
});
const failures:[string,()=>Promise<Response>][]=[
 ...[401,403,404,409,500,503].map(status=>[`HTTP${status} with forbidden body`,async()=>Response.json({family:'forbidden'},{status})] as [string,()=>Promise<Response>]),
 ['transport',async()=>{throw Error('synthetic transport loss');}],['JSON',async()=>new Response('{invalid',{status:200})],
 ...['invalid_request','idempotency_conflict','temporarily_unavailable','unknown'].map(family=>[`other family ${family}`,async()=>Response.json({family,privateNotes:'PRIVATE'})] as [string,()=>Promise<Response>]),
 ['missing family',async()=>Response.json({})],['null body',async()=>Response.json(null)],['array body',async()=>Response.json([{family:'forbidden'}])],['string body',async()=>Response.json('forbidden')],
 ...(['committed','already_applied'] as const).flatMap(family=>[
  [`${family} missing blockId`,async()=>Response.json({family,durability:'pending-reconciliation'})],
  [`${family} malformed blockId`,async()=>Response.json({family,blockId:'bad',durability:'pending-reconciliation'})],
  [`${family} missing durability`,async()=>Response.json({family,blockId:id(4)})],
  [`${family} wrong durability`,async()=>Response.json({family,blockId:id(4),durability:'durable'})],
 ] as [string,()=>Promise<Response>][]),
];
for(const [label,reply] of failures)test(`${label} remains unavailable and explicit retry keeps original intent`,async()=>{
 const h=harness(reply),input=attempt();const sending=h.guard.service.block(input);input.pairingId=id(8);input.commandId=id(9);
 assert.deepEqual(await sending,{state:'unavailable'});assert.equal(h.guard.uncertain(),true);assert.equal(h.guard.hasUncertainIntent(),true);assert.equal(h.sent.length,1);assert.deepEqual(h.sent[0]!.body,expectedBody);
 await h.guard.service.block({pairingId:id(7),commandId:id(8)});await Promise.resolve();assert.equal(h.sent.length,1,'no automatic/new-key replay');
 assert.deepEqual(await h.guard.retry(),{state:'unavailable'});assert.equal(h.sent.length,2);assert.equal(h.sent[1]!.serialized,h.sent[0]!.serialized);assert.deepEqual(h.sent[1]!.body,expectedBody);assert.equal(h.guard.uncertain(),true);
});
test('CSRF failure stays unresolved without POST; explicit retry retains original key/token',async()=>{
 let csrf=0;const h=harness(async()=>Response.json({family:'committed',blockId:id(4),durability:'pending-reconciliation'}),async()=>{if(++csrf===1)throw Error('synthetic CSRF unavailable');return 'synthetic-csrf';});
 const input=attempt();assert.deepEqual(await h.guard.service.block(input),{state:'unavailable'});input.pairingId=id(8);input.commandId=id(9);assert.equal(h.sent.length,0);assert.equal(h.guard.uncertain(),true);
 await h.guard.service.block({pairingId:id(7),commandId:id(8)});assert.equal(h.sent.length,0);assert.equal(h.csrfCalls(),1);
 assert.deepEqual(await h.guard.retry(),{state:'pending-durable-reconciliation'});assert.equal(h.sent.length,1);assert.equal(h.csrfCalls(),2);assert.deepEqual(h.sent[0]!.body,expectedBody);assert.equal(h.guard.uncertain(),false);
});
