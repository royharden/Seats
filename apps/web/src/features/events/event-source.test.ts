import assert from"node:assert/strict";import{test}from"node:test";import{createEventSource,type EventCommandInput,type EventDraft,type EventTransportOptions}from"./event-source.ts";
const id="b5000000-0000-4000-8000-000000000006";
const input:EventCommandInput={action:"cancel",occurrenceId:id};
const options=(patch:Partial<EventTransportOptions>):EventTransportOptions=>({currentWard:()=>"ward",currentSessionGeneration:()=>"generation1",lifecycleSignal:new AbortController().signal,csrf:async()=>"token",newCommandId:()=>id,...patch});
for(const change of["ward","generation","cancel"]as const)test(`event command ${change} during CSRF prevents dispatch`,async()=>{
 let ward="ward",generation="generation1",sends=0;const a=new AbortController();const source=createEventSource(options({currentWard:()=>ward,currentSessionGeneration:()=>generation,lifecycleSignal:a.signal,csrf:async()=>{await Promise.resolve();if(change==="ward")ward="other";if(change==="generation")generation="generation2";if(change==="cancel")a.abort();return"token";},fetcher:async()=>{sends++;throw Error("must not send");}}));
 assert.deepEqual(await source.command(input,1),{kind:"refused",family:"forbidden"});assert.equal(sends,0);assert.equal(source.hasUncertainIntent(),false);
});
test("event uncertain retry retains key/body across403 and refuses retarget until receipt resolution",async()=>{
 const sent:string[]=[];let keys=0;const source=createEventSource(options({newCommandId:()=>`key-${++keys}`,fetcher:async(_url,o)=>{sent.push(String(o!.body));assert.equal(o!.credentials,"same-origin");assert.equal(o!.cache,"no-store");assert.ok(o!.signal);if(sent.length===1)throw Error("response lost");if(sent.length===2)return Response.json({family:"forbidden"},{status:403});return Response.json({family:"already_applied",occurrenceId:id,committedVersion:2});}}));
 assert.equal((await source.command(input,1)).kind,"uncertain");assert.equal((await source.command(input,1)).kind,"uncertain");assert.equal(source.hasUncertainIntent(),true);
 assert.deepEqual(await source.command({...input,occurrenceId:"other"},1),{kind:"refused",family:"resolve_previous_event"});assert.equal(sent.length,2);assert.equal(keys,1);assert.equal(sent[0],sent[1]);
 assert.deepEqual(await source.command(input,1),{kind:"success",value:{occurrenceId:id,revision:2}});assert.equal(sent[0],sent[2]);assert.equal(source.hasUncertainIntent(),false);
});
test("event authority changes during response cannot expose or clear an unresolved mutation",async()=>{
 let generation="first";const source=createEventSource(options({currentSessionGeneration:()=>generation,fetcher:async()=>{generation="other";return Response.json({family:"committed",occurrenceId:id,committedVersion:2});}}));
 assert.deepEqual(await source.command(input,1),{kind:"refused",family:"forbidden"});assert.equal(source.hasUncertainIntent(),true);
});
test("malformed event commit retains uncertainty; definite first refusal permits corrected input",async()=>{
 let malformed=true;const source=createEventSource(options({fetcher:async()=>malformed?Response.json({family:"committed",occurrenceId:"foreign data",committedVersion:2}):Response.json({family:"forbidden"},{status:403})}));
 assert.equal((await source.command(input,1)).kind,"uncertain");malformed=false;assert.equal((await source.command(input,1)).kind,"uncertain");assert.equal(source.hasUncertainIntent(),true);
 const fresh=createEventSource(options({fetcher:async()=>Response.json({family:"version_conflict"},{status:409})}));assert.deepEqual(await fresh.command(input,1),{kind:"refused",family:"version_conflict"});assert.equal(fresh.hasUncertainIntent(),false);
});

const draft=():EventDraft=>({label:"Tomorrow event",localDate:"2026-10-16",startLocal:"10:00",timezone:"America/New_York",durationMinutes:60,
 destination:{label:"Community hall",placeId:"synthetic-hall",revision:1},
 deadlines:{requestOpensAt:"2026-10-15T14:00:00Z",confirmationClosesAt:"2026-10-16T12:00:00Z",publishAt:"2026-10-16T13:00:00Z",requestClosesAt:"2026-10-16T13:30:00Z"},
 driverOfferWindow:{opensAt:"2026-10-15T14:00:00Z",closesAt:"2026-10-16T12:00:00Z"},insertionWindow:{opensAt:"2026-10-16T13:00:00Z",closesAt:"2026-10-16T13:30:00Z"}});
// Regression: caller mutations during either CSRF await must never retarget the
// captured command or change its nested data under an unresolved command key.
for(const action of["unchanged","cancel","create","revise"]as const)test(`event captured ${action} intent survives CSRF mutation and uncertain retries`,async()=>{
 const command:EventCommandInput=action==="create"?{action,draft:draft(),audiencePersonIds:[id],previewDigest:"a".repeat(64)}:
  action==="revise"?{action,occurrenceId:id,draft:draft(),audiencePersonIds:[id],previewDigest:"a".repeat(64)}:{action:"cancel",occurrenceId:id};
 const expectedVersion=action==="create"?0:1;
 const original=JSON.stringify(command),sent:string[]=[];let keys=0;
 const source=createEventSource(options({newCommandId:()=>`key-${++keys}`,csrf:async()=>{
  await Promise.resolve();
  if(action==="cancel"&&command.action==="cancel")command.occurrenceId="b5000000-0000-4000-8000-000000000007";
  if(command.action!=="cancel"){
   command.audiencePersonIds.push("b5000000-0000-4000-8000-000000000007");command.draft.destination.label="Changed destination";
   command.draft.destination.revision=9;command.draft.deadlines.publishAt="2026-10-16T15:00:00Z";command.draft.driverOfferWindow.closesAt="2026-10-16T14:00:00Z";
   if(command.draft.insertionWindow)command.draft.insertionWindow.closesAt="2026-10-16T16:00:00Z";
  }
  return"token";
 },fetcher:async(_url,o)=>{
  sent.push(String(o!.body));if(sent.length===1)throw Error("response lost");
  return sent.length===2?Response.json({family:"forbidden"},{status:403}):Response.json({family:"already_applied",occurrenceId:id,committedVersion:expectedVersion+1});
 }}));
 assert.equal((await source.command(command,expectedVersion)).kind,"uncertain");
 assert.deepEqual(JSON.parse(sent[0]!).payload,JSON.parse(original),"first dispatch must use captured intent");
 assert.equal(source.hasUncertainIntent(),true);
 for(let attempt=0;attempt<2;attempt++){
  // Restore the same caller object, including nested input, before retrying.
  Object.assign(command,JSON.parse(original));
  assert.equal((await source.command(command,expectedVersion)).kind,attempt===0?"uncertain":"success");
  assert.equal(sent[attempt+1],sent[0],"same command key must send identical bytes");
  assert.equal(source.hasUncertainIntent(),attempt===0);
 }
 assert.equal(keys,1);assert.equal(sent.length,3);assert.equal(JSON.parse(sent[0]!).expected_version,expectedVersion);
});
