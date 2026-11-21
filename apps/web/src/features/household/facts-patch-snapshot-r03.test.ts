/** what_bug_this_catches: awaiting CSRF lets caller mutation/private fields or
 * toJSON change an already-entered facts intent. Fake fetch/CSRF only. */
import assert from 'node:assert/strict';
import test from 'node:test';
import {createAccountClient,EntryError,type FactPatch} from '../account/client.ts';
const original=()=>({birthDate:'1980-02-29',sex:'female',carSeatNeed:'needed'});
function harness(onPatch:()=>Promise<Response>=async()=>Response.json({value:{revision:5}})){
 const pending:((response:Response)=>void)[]=[],sent:{path:unknown;init:RequestInit;body:unknown}[]=[];
 const client=createAccountClient({wardId:'synthetic-ward',fetch:async(path,init)=>{
   assert.equal(init?.credentials,'same-origin');assert.equal(init?.cache,'no-store');assert.equal(init?.redirect,'error');
   if(path==='/v1/auth/csrf'){assert.equal(init.method,'GET');return new Promise<Response>(resolve=>pending.push(resolve));}
   assert.equal(init?.method,'PATCH');assert.equal(new Headers(init.headers).get('x-seats-csrf'),'synthetic-csrf');
   sent.push({path,init,body:JSON.parse(String(init.body))});return onPatch();
 }});
 return {client,pending,sent,release(index=0,response=Response.json({csrfToken:'synthetic-csrf'})){assert.ok(pending[index]);pending[index]!(response);}};
}
function patch(value:unknown){return value as FactPatch;}
for(const mode of ['mutate','delete','private','toJSON'] as const)test(`entry snapshot survives ${mode} while CSRF pending`,async()=>{
 const raw:Record<string,unknown>={...original()};let toJSONCalls=0;
 if(mode==='private')raw.privateNotes={phone:'PRIVATE-EXTENSION'};
 if(mode==='toJSON')raw.toJSON=()=>{toJSONCalls++;return {birthDate:'2000-01-01',privateNotes:'PRIVATE-EXTENSION'};};
 const h=harness();const sending=h.client.updateFacts('person/A',4,patch(raw));assert.equal(h.pending.length,1);assert.equal(h.sent.length,0);
 if(mode==='delete'){delete raw.birthDate;delete raw.sex;delete raw.carSeatNeed;}
 else {raw.birthDate='2000-01-01';raw.sex='male';raw.carSeatNeed='none';raw.privateLater='PRIVATE-EXTENSION';}
 h.release();assert.deepEqual(await sending,{revision:5});assert.equal(h.sent.length,1);
 assert.equal(h.sent[0]!.path,'/v1/people/person%2FA/facts');assert.deepEqual(h.sent[0]!.body,{expectedRevision:4,patch:original()});assert.equal(toJSONCalls,0);
});
const semantics:[string,Record<string,unknown>,Record<string,unknown>][]=[['empty',{},{}],['undefined',{birthDate:undefined,sex:undefined,carSeatNeed:undefined},{}],['null',{birthDate:null,sex:null,carSeatNeed:null},{birthDate:null,sex:null,carSeatNeed:null}],['mixed',{birthDate:null,sex:undefined,carSeatNeed:'none'},{birthDate:null,carSeatNeed:'none'}]];
for(const [label,raw,expected] of semantics)test(`${label} optional fields retain original JSON semantics`,async()=>{
 const h=harness();const sending=h.client.updateFacts('person',0,patch(raw));raw.birthDate='1990-01-01';raw.sex='female';raw.carSeatNeed='needed';h.release();await sending;assert.deepEqual(h.sent[0]!.body,{expectedRevision:0,patch:expected});
});
test('reversed CSRF completion keeps concurrent original person/revision/patch isolated',async()=>{
 const h=harness();const a:Record<string,unknown>={...original()},b:Record<string,unknown>={birthDate:null,sex:null,carSeatNeed:'not-sure'};
 const one=h.client.updateFacts('person-one',0,patch(a)),two=h.client.updateFacts('person-two',9,patch(b));
 assert.equal(h.pending.length,2);Object.assign(a,{birthDate:'2000-01-01',sex:'male',privateNotes:'PRIVATE'});delete b.birthDate;b.carSeatNeed='none';
 h.release(1);await two;assert.equal(h.sent.length,1);assert.equal(h.sent[0]!.path,'/v1/people/person-two/facts');assert.deepEqual(h.sent[0]!.body,{expectedRevision:9,patch:{birthDate:null,sex:null,carSeatNeed:'not-sure'}});
 h.release(0);await one;assert.equal(h.sent.length,2);assert.equal(h.sent[1]!.path,'/v1/people/person-one/facts');assert.deepEqual(h.sent[1]!.body,{expectedRevision:0,patch:original()});
});
for(const [label,response,status] of [['401',new Response('',{status:401}),401],['503',new Response('',{status:503}),503],['empty-token',Response.json({csrfToken:''}),403],['missing-token',Response.json({}),403]] as const)test(`required CSRF ${label} never dispatches PATCH`,async()=>{
 const h=harness();const sending=h.client.updateFacts('person',4,patch(original()));h.release(0,response);
 await assert.rejects(sending,e=>e instanceof EntryError&&e.status===status);assert.equal(h.sent.length,0);assert.equal(h.pending.length,1);
});
for(const loss of ['network','json'] as const)test(`post-send ${loss} loss does not replay original intent`,async()=>{
 const h=harness(async()=>{if(loss==='network')throw Error('synthetic response loss');return new Response('{invalid',{status:200});});
 const raw:Record<string,unknown>={...original()};const sending=h.client.updateFacts('person',4,patch(raw));raw.birthDate=null;h.release();await assert.rejects(sending,EntryError);await Promise.resolve();assert.equal(h.sent.length,1);assert.equal(h.pending.length,1);assert.deepEqual(h.sent[0]!.body,{expectedRevision:4,patch:original()});
});
