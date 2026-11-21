import assert from "node:assert/strict";import{test}from"node:test";
import{createRequestEntrySource,type RequestEntryInput,type RequestEntryTransportOptions}from"./request-entry-source.ts";
const source=(options:Omit<RequestEntryTransportOptions,"currentSessionGeneration"|"lifecycleSignal">&Partial<Pick<RequestEntryTransportOptions,"currentSessionGeneration"|"lifecycleSignal">>)=>
 createRequestEntrySource({currentSessionGeneration:()=>"session-v1",lifecycleSignal:new AbortController().signal,...options});
const input:RequestEntryInput={occurrenceId:"event",riderIds:["self"],outbound:"required",return:"declined",pickup:{source:"entered",addressLine:"Fictional booked address"}};

test("foreign session response cannot release original intent or disclose old receipt",async()=>{
 let generation="self-v1";
 const entry=source({currentWard:()=>"ward",currentSessionGeneration:()=>generation,csrf:async()=>"csrf",newCommandId:()=>"id",
  fetcher:async()=>{generation="foreign-v2";return Response.json({family:"committed",requestId:"b5000000-0000-4000-8000-000000000006"});}});
 assert.deepEqual(await entry.submit(input),{kind:"refused",family:"forbidden"});
 assert.equal(entry.hasUncertainIntent(),true,"old possible commit stays unresolved; new session must remount, never reuse it");
});
test("request timeout retry uses same command id and same separate-leg payload",async()=>{
 const commands:Record<string,unknown>[]=[];let calls=0;
 const entry=source({currentWard:()=>"ward",csrf:async()=>"csrf",newCommandId:()=>"one-intent",fetcher:async(_url,opts)=>{
  assert.equal(opts!.credentials,"same-origin");assert.equal(opts!.cache,"no-store");commands.push(JSON.parse(String(opts!.body)));
  if(++calls===1)throw Error("unknown commit");return Response.json({family:"already_applied",requestId:"b5000000-0000-4000-8000-000000000006"});}});
 assert.deepEqual(await entry.submit(input),{kind:"uncertain"});assert.equal(entry.hasUncertainIntent(),true);
 assert.deepEqual(await entry.submit(input),{kind:"committed",requestId:"b5000000-0000-4000-8000-000000000006"});assert.deepEqual(commands[0],commands[1]);
 assert.equal((commands[0]!.payload as {return:string}).return,"declined");assert.equal(entry.hasUncertainIntent(),false);
});
test("malformed success id is not released into navigation and retry retains intent",async()=>{
 const s=source({currentWard:()=>"ward",csrf:async()=>"csrf",newCommandId:()=>"id",fetcher:async()=>Response.json({family:"committed",requestId:"private-phone-or-address"})});
 assert.deepEqual(await s.submit(input),{kind:"uncertain"});assert.equal(s.hasUncertainIntent(),true);
});
test("uncertain edit or different household ward cannot create another request",async()=>{
 let ward="own",calls=0;const s=source({currentWard:()=>ward,csrf:async()=>"csrf",newCommandId:()=>"id",fetcher:async()=>{calls++;throw Error("timeout");}});
 await s.submit(input);assert.deepEqual(await s.submit({...input,return:"required"}),{kind:"refused",family:"resolve_previous_request"});ward="other";
 assert.equal((await s.submit(input)).kind,"refused");assert.equal(calls,1);
});
test("definite server ownership refusal never claims a stored request",async()=>{
 const s=source({currentWard:()=>"ward",csrf:async()=>"csrf",fetcher:async()=>Response.json({family:"forbidden"},{status:403}),newCommandId:()=>"id"});
 assert.deepEqual(await s.submit(input),{kind:"refused",family:"forbidden"});assert.equal(s.hasUncertainIntent(),false);
});
for(const change of ["ward","generation","signed-out","cancelled"] as const){
 test(`pre-dispatch ${change} during CSRF wait sends nothing`,async()=>{
  let ward:string|null="own",generation:string|null="session-v1",sends=0;const abort=new AbortController();
  const s=source({currentWard:()=>ward,currentSessionGeneration:()=>generation,lifecycleSignal:abort.signal,newCommandId:()=>"id",
   csrf:async()=>{await Promise.resolve();if(change==="ward")ward="other";if(change==="generation")generation="session-v2";if(change==="signed-out")generation=null;if(change==="cancelled")abort.abort();return"csrf";},
   fetcher:async()=>{sends++;return Response.json({family:"committed",requestId:"b5000000-0000-4000-8000-000000000006"});}});
  assert.deepEqual(await s.submit(input),{kind:"refused",family:"forbidden"});assert.equal(sends,0);assert.equal(s.hasUncertainIntent(),false,"no uncertainty before any send");
 });
}
test("unchanged ward/generation after asynchronous CSRF sends exactly one captured intent",async()=>{
 let sends=0;const s=source({currentWard:()=>"own",newCommandId:()=>"id",csrf:async()=>{await Promise.resolve();return"csrf";},fetcher:async(_url,opts)=>{
  sends++;assert.equal(JSON.parse(String(opts!.body)).tenant_context,"own");return Response.json({family:"committed",requestId:"b5000000-0000-4000-8000-000000000006"});}});
 assert.equal((await s.submit(input)).kind,"committed");assert.equal(sends,1);
});
test("context changes on uncertain retry retain original intent without a second POST",async()=>{
 let generation="session-v1",csrfCalls=0,sends=0;
 const s=source({currentWard:()=>"own",currentSessionGeneration:()=>generation,newCommandId:()=>"id",csrf:async()=>{if(++csrfCalls===2)generation="session-v2";return"csrf";},fetcher:async()=>{sends++;throw Error("possible commit");}});
 assert.equal((await s.submit(input)).kind,"uncertain");assert.equal((await s.submit(input)).kind,"refused");assert.equal(sends,1);assert.equal(s.hasUncertainIntent(),true);
 assert.deepEqual(await s.submit({...input,return:"required"}),{kind:"refused",family:"resolve_previous_request"});assert.equal(sends,1);
});
test("missing CSRF before first dispatch is definite refusal, not a possible saved ride",async()=>{
 let sends=0;const s=source({currentWard:()=>"own",newCommandId:()=>"id",csrf:async()=>null,fetcher:async()=>{sends++;throw Error("must not send");}});
 assert.deepEqual(await s.submit(input),{kind:"refused",family:"csrf_unavailable"});assert.equal(sends,0);assert.equal(s.hasUncertainIntent(),false);
});
test("refused retry preserves possible earlier commit until the original receipt resolves",async()=>{
 const bodies:string[]=[];let keys=0;
 const s=source({currentWard:()=>"own",csrf:async()=>"csrf",newCommandId:()=>`intent-${++keys}`,fetcher:async(_url,opts)=>{
  bodies.push(String(opts!.body));if(bodies.length===1)throw Error("possible committed response lost");
  if(bodies.length===2)return Response.json({family:"forbidden"},{status:403});
  return Response.json({family:"already_applied",requestId:"b5000000-0000-4000-8000-000000000006"});}});
 assert.deepEqual(await s.submit(input),{kind:"uncertain"});
 assert.deepEqual(await s.submit(input),{kind:"uncertain"});assert.equal(s.hasUncertainIntent(),true);
 assert.deepEqual(await s.submit({...input,return:"required"}),{kind:"refused",family:"resolve_previous_request"});
 assert.equal(bodies.length,2);assert.equal(keys,1);assert.equal(bodies[0],bodies[1]);
 assert.deepEqual(await s.submit(input),{kind:"committed",requestId:"b5000000-0000-4000-8000-000000000006"});
 assert.equal(bodies[2],bodies[0]);assert.equal(s.hasUncertainIntent(),false);
 assert.equal((await s.submit({...input,return:"required"})).kind,"committed");assert.equal(keys,2);
});
test("session generation change after a parsed success does not release the original intent",async()=>{
 let reads=0;
 const s=source({currentWard:()=>"own",currentSessionGeneration:()=>++reads>=4?"replaced-session":"session-v1",csrf:async()=>"csrf",newCommandId:()=>"id",
  fetcher:async()=>Response.json({family:"committed",requestId:"b5000000-0000-4000-8000-000000000006"})});
 const result=await s.submit(input);
 assert.equal(result.kind,"refused");
 assert.equal("requestId" in result,false);
 assert.equal(s.hasUncertainIntent(),true);
});
test("first-attempt definite refusal permits a corrected new intent",async()=>{
 let calls=0,keys=0;const s=source({currentWard:()=>"own",csrf:async()=>"csrf",newCommandId:()=>`intent-${++keys}`,fetcher:async()=>{
  if(++calls===1)return Response.json({family:"forbidden"},{status:403});
  return Response.json({family:"committed",requestId:"b5000000-0000-4000-8000-000000000006"});}});
 assert.deepEqual(await s.submit(input),{kind:"refused",family:"forbidden"});assert.equal(s.hasUncertainIntent(),false);
 assert.equal((await s.submit({...input,return:"required"})).kind,"committed");assert.equal(calls,2);assert.equal(keys,2);
});

const requestId="b5000000-0000-4000-8000-000000000006";
// Regression: an unexpected 2xx family previously released a possibly-sent command.
for(const status of [200,201,202,206,299])for(const family of ["unexpected","forbidden"]){
 test(`ambiguous HTTP${status} ${family} retains the original command through edits and a denied retry`,async()=>{
  let keys=0;const bodies:string[]=[];
  const s=source({currentWard:()=>"own",csrf:async()=>"csrf",newCommandId:()=>`intent-${++keys}`,fetcher:async(_url,opts)=>{
   bodies.push(String(opts!.body));
   if(bodies.length===1)return Response.json({family},{status});
   if(bodies.length===2)return Response.json({family:"forbidden"},{status:403});
   return Response.json({family:"already_applied",requestId});
  }});
  assert.deepEqual(await s.submit(input),{kind:"uncertain"});assert.equal(s.hasUncertainIntent(),true);
  for(const edit of [{...input,return:"required" as const},{...input,riderIds:["other"]},{...input,pickup:{source:"profile" as const}}]){
   assert.deepEqual(await s.submit(edit),{kind:"refused",family:"resolve_previous_request"});
  }
  assert.equal(bodies.length,1);assert.equal(keys,1);
  assert.deepEqual(await s.submit(input),{kind:"uncertain"});assert.equal(s.hasUncertainIntent(),true);
  assert.deepEqual(await s.submit(input),{kind:"committed",requestId});
  assert.equal(bodies.length,3);assert.ok(bodies.every(body=>body===bodies[0]));assert.equal(keys,1);
  const command=JSON.parse(bodies[0]!);assert.equal(command.tenant_context,"own");assert.equal(command.expected_version,0);
  assert.deepEqual(command.payload,{occurrence_id:input.occurrenceId,rider_ids:input.riderIds,outbound:"required",return:"declined",
   pickup:{source:"entered",address_line:"Fictional booked address"}});
  assert.equal(s.hasUncertainIntent(),false);
 });
}

for(const value of [null,{},[],{family:"committed"},{family:"already_applied",requestId:23},{family:"committed",requestId:"private details"}]){
 test(`malformed positive receipt ${JSON.stringify(value)} never fabricates success`,async()=>{
  const bodies:string[]=[];const s=source({currentWard:()=>"own",csrf:async()=>"csrf",newCommandId:()=>"one",fetcher:async(_url,opts)=>{
   bodies.push(String(opts!.body));return bodies.length===1?Response.json(value,{status:202}):Response.json({family:"committed",requestId});
  }});
  assert.deepEqual(await s.submit(input),{kind:"uncertain"});assert.equal(s.hasUncertainIntent(),true);
  assert.deepEqual(await s.submit(input),{kind:"committed",requestId});assert.equal(bodies[1],bodies[0]);
 });
}
for(const status of [204,205])test(`empty HTTP${status} keeps possible-send custody`,async()=>{
 const s=source({currentWard:()=>"own",csrf:async()=>"csrf",newCommandId:()=>"one",fetcher:async()=>new Response(null,{status})});
 assert.deepEqual(await s.submit(input),{kind:"uncertain"});assert.equal(s.hasUncertainIntent(),true);
});
for(const status of [200,201,202,206,299])for(const family of ["committed","already_applied"]){
 test(`valid ${family} UUID receipt still succeeds on HTTP${status}`,async()=>{
  const s=source({currentWard:()=>"own",csrf:async()=>"csrf",newCommandId:()=>"one",fetcher:async()=>Response.json({family,requestId},{status})});
  assert.deepEqual(await s.submit(input),{kind:"committed",requestId});assert.equal(s.hasUncertainIntent(),false);
 });
}
for(const status of [400,403,409,422])test(`definite first HTTP${status} refusal allows a new corrected command`,async()=>{
 let calls=0,keys=0;const s=source({currentWard:()=>"own",csrf:async()=>"csrf",newCommandId:()=>`intent-${++keys}`,fetcher:async()=>{
  return ++calls===1?Response.json({family:"forbidden"},{status}):Response.json({family:"committed",requestId});
 }});
 assert.deepEqual(await s.submit(input),{kind:"refused",family:"forbidden"});assert.equal(s.hasUncertainIntent(),false);
 assert.deepEqual(await s.submit({...input,return:"required"}),{kind:"committed",requestId});assert.equal(keys,2);
});

test("pending duplicate cannot send or mint a second command while an ambiguous reply is delayed",async()=>{
 let finish!:(response:Response)=>void,sends=0,keys=0;
 const s=source({currentWard:()=>"own",csrf:async()=>"csrf",newCommandId:()=>`intent-${++keys}`,fetcher:async()=>{
  sends++;return new Promise<Response>(resolve=>{finish=resolve;});
 }});
 const work=s.submit(input);await Promise.resolve();
 assert.deepEqual(await s.submit({...input,return:"required"}),{kind:"pending"});assert.equal(sends,1);assert.equal(keys,1);
 finish(Response.json({family:"unexpected"}));assert.deepEqual(await work,{kind:"uncertain"});assert.equal(sends,1);
});
test("missing CSRF after ambiguous success keeps intent without another send",async()=>{
 let token:string|null="csrf",sends=0;
 const s=source({currentWard:()=>"own",csrf:async()=>token,newCommandId:()=>"one",fetcher:async()=>{sends++;return Response.json({family:"unexpected"});}});
 assert.deepEqual(await s.submit(input),{kind:"uncertain"});token=null;
 assert.deepEqual(await s.submit(input),{kind:"uncertain"});assert.equal(s.hasUncertainIntent(),true);assert.equal(sends,1);
});
for(const change of ["ward","generation","cancelled"] as const){
 test(`post-dispatch ${change} hides a receipt and preserves original intent`,async()=>{
  let ward="own",generation="one",sends=0,keys=0;const abort=new AbortController();
  const s=source({currentWard:()=>ward,currentSessionGeneration:()=>generation,lifecycleSignal:abort.signal,csrf:async()=>"csrf",newCommandId:()=>`intent-${++keys}`,
   fetcher:async()=>{sends++;if(change==="ward")ward="other";if(change==="generation")generation="other";if(change==="cancelled")abort.abort();
    return Response.json({family:"committed",requestId});}});
  assert.deepEqual(await s.submit(input),{kind:"refused",family:"forbidden"});assert.equal(s.hasUncertainIntent(),true);
  assert.equal((await s.submit({...input,return:"required"})).kind,"refused");assert.equal(sends,1);assert.equal(keys,1);
 });
 test(`${change} after ambiguous success cannot replace unresolved command`,async()=>{
  let ward="own",generation="one",sends=0,keys=0;const abort=new AbortController();
  const s=source({currentWard:()=>ward,currentSessionGeneration:()=>generation,lifecycleSignal:abort.signal,csrf:async()=>"csrf",newCommandId:()=>`intent-${++keys}`,
   fetcher:async()=>{sends++;return Response.json({family:"unexpected"});}});
  assert.deepEqual(await s.submit(input),{kind:"uncertain"});
  if(change==="ward")ward="other";if(change==="generation")generation="other";if(change==="cancelled")abort.abort();
  assert.equal((await s.submit(input)).kind,"refused");assert.equal(s.hasUncertainIntent(),true);assert.equal(sends,1);assert.equal(keys,1);
 });
}
