/** what_bug_this_catches: Date.parse normalizes impossible/incomplete wire times,
 * allowing malformed history to replace cleared private rows as authorized data.
 * Raw literals match pinned author artifacts, not normalized READY samples.
 * Only injected inert fetch is used; no real network/DB/current authority proof. */
import assert from 'node:assert/strict';
import test from 'node:test';
import {createHistoryHttpService} from './http-service.ts';
import {createHistoryController, HISTORY_UNAVAILABLE} from './controller.ts';
const id=(n:number)=>`10000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const validTimes=['2026-10-18T18:00:00Z','2026-10-18T18:00:00+05:30','2026-10-18T18:00:00-04:00','2026-10-18T18:00:00.123Z','2026-10-18T18:00:00.123456+02:00','2024-02-29T23:59:59Z'];
const invalidTimes=['2026-10-18','2026-10-18T18:00Z','2026-02-30T18:00:00Z','2026-10-18T24:00:00Z','2026-10-18T18:00:00','2026-10-18 18:00:00Z','2025-02-29T18:00:00Z','2026-04-31T18:00:00+02:00','2026-10-18T18:60:00Z','2026-10-18T18:00:60Z','2026-10-18T18:00:00+24:00','2026-10-18T18:00:00Zjunk'];
function payload(lastShownAt:string){return {outcome:'allowed',secret:'PRIVATE-EXTRA',history:{kind:'rider',hasEarlier:false,privateContext:'PRIVATE-EXTRA',rows:[{id:id(3),sunday:'2026-10-18',direction:'home',state:'assigned',lastShownAt,driverFirstName:'Synthetic',vehicle:'van',pickupAddress:'SYNTHETIC-PRIVATE-ADDRESS',requestedByName:null,phone:'PRIVATE-EXTRA',otherRiderNames:['PRIVATE-EXTRA']}]}};}
function service(read:()=>Promise<Response>){let calls=0;return {client:createHistoryHttpService({tenantId:id(1),audience:{kind:'rider',subjectId:id(2)},csrf:async()=>{throw Error('unexpected CSRF call');},fetch:async(path,init)=>{calls++;assert.equal(path,`/v1/history/rider/${id(2)}`);assert.equal(init?.method,'GET');assert.equal(init?.credentials,'same-origin');assert.equal(init?.cache,'no-store');return read();}}),calls:()=>calls};}
const reply=(time:string)=>Response.json(payload(time));
for(const time of invalidTimes)test(`raw malformed lastShownAt ${time} is unavailable and clears old rows`,async()=>{
 let current=validTimes[0]!;
 const h=service(async()=>reply(current));
 assert.equal((await h.client.history({showEarlier:false})).outcome,'allowed');
 const events:unknown[]=[];const controller=createHistoryController(h.client,s=>events.push(s));
 await controller.refresh();assert.equal(controller.state.phase,'ready');assert.equal(controller.state.history?.rows.length,1);
 current=time;const loading=controller.refresh();
 assert.equal(controller.state.phase,'loading');assert.equal(controller.state.history,undefined,'clear before reauthorization settles');
 await loading;assert.equal(controller.state.phase,'unavailable');assert.equal(controller.state.message,HISTORY_UNAVAILABLE);assert.equal(controller.state.history,undefined);
 assert.equal(JSON.stringify(controller.state).includes('SYNTHETIC-PRIVATE-ADDRESS'),false);
 assert.deepEqual(await h.client.history({showEarlier:false}),{outcome:'unavailable'});assert.equal(h.calls(),4);
 assert.equal(JSON.stringify(events.at(-1)).includes('PRIVATE-EXTRA'),false);
});
for(const time of validTimes)test(`valid complete lastShownAt preserved literally ${time}`,async()=>{
 const h=service(async()=>reply(time));const result=await h.client.history({showEarlier:false});assert.equal(result.outcome,'allowed');
 if(result.outcome!=='allowed'||result.history.kind!=='rider')throw Error('expected rider data');
 assert.equal(result.history.rows[0]!.lastShownAt,time);
 assert.deepEqual(Object.keys(result).sort(),['history','outcome']);
 assert.deepEqual(Object.keys(result.history).sort(),['hasEarlier','kind','rows']);
 assert.deepEqual(Object.keys(result.history.rows[0]!).sort(),['direction','driverFirstName','id','lastShownAt','pickupAddress','requestedByName','state','sunday','vehicle']);
 assert.equal(JSON.stringify(result).includes('PRIVATE-EXTRA'),false);
 assert.equal(h.calls(),1);
});
test('malformed newer reauthorization cannot be overwritten by late valid HTTP result',async()=>{
 let release!:(response:Response)=>void,calls=0;
 const h=service(async()=>++calls===1?new Promise<Response>(resolve=>{release=resolve;}):reply(invalidTimes[2]!));
 const controller=createHistoryController(h.client,()=>{});
 const old=controller.refresh();await controller.refresh();assert.equal(controller.state.phase,'unavailable');assert.equal(controller.state.history,undefined);
 release(reply(validTimes[0]!));await old;assert.equal(controller.state.phase,'unavailable');assert.equal(controller.state.history,undefined);assert.equal(h.calls(),2);
});
