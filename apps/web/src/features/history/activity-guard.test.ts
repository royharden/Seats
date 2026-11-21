import assert from "node:assert/strict";
import test from "node:test";
import { guardHistoryActivity } from "./activity-guard.ts";
import type { BlockResult, HistoryService } from "./service.ts";
const base=(block:HistoryService["block"]):HistoryService=>({history:async()=>({outcome:"unavailable"}),picker:async()=>({state:"unavailable"}),block});

test("unknown block outcome holds navigation and retries only its original key and token",async()=>{
  // what_bug_this_catches: generating a second block command after a lost response or dropping the original action on tab navigation.
  const seen:{pairingId:string;commandId:string}[]=[];
  const guard=guardHistoryActivity(base(async input=>{seen.push({...input});return{state:seen.length===1?"unavailable":"pending-durable-reconciliation"};}));
  const input={pairingId:"opaque-original",commandId:"original-key"};
  await guard.service.block(input);input.pairingId="changed";input.commandId="new-key";
  assert.equal(guard.hasUncertainIntent(),true);
  assert.deepEqual(await guard.service.block({pairingId:"new-selection",commandId:"new-command"}),{state:"unavailable"});assert.equal(seen.length,1);
  await guard.service.history({showEarlier:false});assert.equal(guard.hasUncertainIntent(),true);
  assert.deepEqual(await guard.retry(),{state:"pending-durable-reconciliation"});
  assert.deepEqual(seen,[{pairingId:"opaque-original",commandId:"original-key"},{pairingId:"opaque-original",commandId:"original-key"}]);assert.equal(guard.hasUncertainIntent(),false);
});

test("in-flight block cannot overlap another command or retry",async()=>{
  // what_bug_this_catches: a double click or navigation race issuing concurrent restrictive commands.
  let finish!:(value:BlockResult)=>void,calls=0;
  const guard=guardHistoryActivity(base(()=>{calls++;return new Promise(resolve=>{finish=resolve;});}));
  const first=guard.service.block({pairingId:"token",commandId:"key"});assert.equal(guard.hasUncertainIntent(),true);
  await guard.retry();await guard.service.block({pairingId:"other",commandId:"other"});assert.equal(calls,1);
  finish({state:"blocked"});await first;assert.equal(guard.hasUncertainIntent(),false);
});

test("a definitive refusal releases only its own attempt and no automatic retry runs",async()=>{
  // what_bug_this_catches: silently retrying a refusal or keeping a completed denied attempt as an authorization claim.
  let calls=0;const guard=guardHistoryActivity(base(async()=>{calls++;return{state:"refused"};}));
  assert.deepEqual(await guard.service.block({pairingId:"token",commandId:"key"}),{state:"refused"});assert.equal(guard.hasUncertainIntent(),false);
  await guard.retry();assert.equal(calls,1);
});

test("security clear forgets original private token and suppresses late completion",async()=>{
  // what_bug_this_catches: an old session's late block response reviving a private screen or retry after logout.
  let finish!:(value:BlockResult)=>void,calls=0;
  const guard=guardHistoryActivity(base(()=>{calls++;return new Promise(resolve=>{finish=resolve;});}));
  const pending=guard.service.block({pairingId:"token",commandId:"key"});guard.clear();finish({state:"blocked"});
  assert.deepEqual(await pending,{state:"unavailable"});assert.equal(guard.hasUncertainIntent(),false);
  await guard.retry();await guard.service.block({pairingId:"token",commandId:"key"});assert.equal(calls,1);
});

test("thrown transport failures remain unresolved until an explicit same-command retry",async()=>{
  // what_bug_this_catches: a network exception being treated as proof no block was applied.
  let calls=0;const guard=guardHistoryActivity(base(async()=>{if(++calls===1)throw new Error("network");return{state:"blocked"};}));
  await guard.service.block({pairingId:"token",commandId:"key"});assert.equal(guard.uncertain(),true);assert.equal(calls,1);
  await guard.retry();assert.equal(calls,2);assert.equal(guard.uncertain(),false);
});
