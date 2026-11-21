/** what_bug_this_catches: malformed block createdAt must not become a ready
 * private list via Date.parse normalization. Raw pinned literal inputs only.
 * Fake GET fetch/CSRF only; new tests never call block create/remove. */
import assert from 'node:assert/strict';
import test from 'node:test';
import {createPrivacyBlockClient} from './block-client.ts';
import {createPrivacyBlockController} from './block-controller.ts';
const id=(n:number)=>`10000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const invalid=['2026-10-18','2026-10-18T18:00Z','2026-02-30T18:00:00Z','2026-10-18T24:00:00Z','2026-10-18T18:00:00','2026-10-18 18:00:00Z','2025-02-29T18:00:00Z','2026-04-31T18:00:00+02:00','2026-10-18T18:60:00Z','2026-10-18T18:00:60Z','2026-10-18T18:00:00+24:00','2026-10-18T18:00:00Zjunk'];
const valid=['2026-10-18T18:00:00Z','2026-10-18T18:00:00+05:30','2026-10-18T18:00:00-04:00','2026-10-18T18:00:00.123Z','2026-10-18T18:00:00.123456+02:00','2024-02-29T23:59:59Z'];
const row=(createdAt:string,blockId=id(2))=>({blockId,createdAt,phone:'PRIVATE-EXTRA',reason:'PRIVATE-EXTRA'});
const reply=(createdAt:string)=>Response.json({blocks:[row(createdAt)],secret:'PRIVATE-EXTRA'});
function harness(read:()=>Promise<Response>){let calls=0;const input={tenantId:id(1),csrf:async()=>{throw Error('CSRF must not run for GET');},fetch:async(path:RequestInfo|URL,init?:RequestInit)=>{
 calls++;assert.equal(path,'/v1/privacy/blocks');assert.equal(init?.method,'GET');assert.equal(init?.credentials,'same-origin');assert.equal(init?.cache,'no-store');assert.equal(init?.redirect,'error');assert.equal(init?.body,undefined);assert.equal(new Headers(init?.headers).get('x-seats-ward'),id(1));assert.equal(new Headers(init?.headers).has('x-seats-csrf'),false);return read();
}};const client=createPrivacyBlockClient(input);input.tenantId=id(9);return {client,calls:()=>calls};}
for(const time of invalid)test(`raw malformed createdAt ${time} rejects neutrally`,async()=>{const h=harness(async()=>reply(time));await assert.rejects(h.client.ownBlocks(),{message:'Privacy is unavailable.'});assert.equal(h.calls(),1);});
for(const time of valid)test(`valid createdAt literal ${time} and only two visible fields`,async()=>{const h=harness(async()=>reply(time));const result=await h.client.ownBlocks();assert.deepEqual(result,[{blockId:id(2),createdAt:time}]);assert.deepEqual(Object.keys(result[0]!).sort(),['blockId','createdAt']);assert.equal(JSON.stringify(result).includes('PRIVATE-EXTRA'),false);assert.equal(h.calls(),1);});
test('empty list remains a successful fresh list',async()=>{assert.deepEqual(await harness(async()=>Response.json({blocks:[],secret:'PRIVATE-EXTRA'})).client.ownBlocks(),[]);});
test('one malformed row rejects whole mixed list rather than returning valid subset',async()=>{const h=harness(async()=>Response.json({blocks:[row(valid[0]!),row(invalid[2]!,id(3))]}));await assert.rejects(h.client.ownBlocks(),{message:'Privacy is unavailable.'});});
test('actual client controller clears prior list before malformed reauthorization',async()=>{
 let current=valid[0]!;const events:unknown[]=[];const h=harness(async()=>reply(current)),controller=createPrivacyBlockController(h.client,s=>events.push(s));
 await controller.load();assert.equal(controller.state.kind,'ready');current=invalid[2]!;const loading=controller.load();assert.deepEqual(controller.state,{kind:'loading'});await loading;assert.deepEqual(controller.state,{kind:'unavailable'});assert.equal(JSON.stringify(events.at(-1)).includes(id(2)),false);
});
test('clear invalidates late valid actual-client list response',async()=>{
 let release!:(r:Response)=>void;const h=harness(()=>new Promise<Response>(resolve=>{release=resolve;})),controller=createPrivacyBlockController(h.client,()=>{});const loading=controller.load();controller.clear();release(reply(valid[0]!));await loading;assert.deepEqual(controller.state,{kind:'signed-out'});
});
test('older valid actual-client response cannot replace newer malformed unavailable list',async()=>{
 let release!:(r:Response)=>void,calls=0;const h=harness(async()=>++calls===1?new Promise<Response>(resolve=>{release=resolve;}):reply(invalid[2]!)),controller=createPrivacyBlockController(h.client,()=>{});const old=controller.load();await controller.load();assert.deepEqual(controller.state,{kind:'unavailable'});release(reply(valid[0]!));await old;assert.deepEqual(controller.state,{kind:'unavailable'});
});
