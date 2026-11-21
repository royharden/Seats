import assert from "node:assert/strict";
import test from "node:test";
import { createHistoryHttpService } from "./http-service.ts";
import { createHistoryController } from "./controller.ts";
import { ASK_LEADERS, NOBODY_YET } from "../../../../../packages/domain/history/picker.ts";
const id=(n:number)=>`10000000-0000-4000-8000-${String(n).padStart(12,"0")}`;
const row={id:id(3),sunday:"2026-10-18",direction:"home",state:"assigned",lastShownAt:"2026-10-18T18:00:00Z",driverFirstName:"Noor",vehicle:"blue van",pickupAddress:"Synthetic pickup",requestedByName:null};
const reply=(value:unknown,status=200)=>new Response(JSON.stringify(value),{status,headers:{"content-type":"application/json"}});

test("rider HTTP history uses scoped same-origin no-store endpoints and strips undeclared private fields",async()=>{
  // what_bug_this_catches: an unconnected UI adapter retaining incidental phones, requestedBy IDs or other riders.
  const calls:{path:string;init:RequestInit}[]=[];
  const service=createHistoryHttpService({tenantId:id(1),audience:{kind:"rider",subjectId:id(2)},csrf:async()=>"csrf",fetch:(async(path,init)=>{
    calls.push({path:String(path),init:init!});return reply({outcome:"allowed",history:{kind:"rider",hasEarlier:true,rows:[{...row,phone:"PHONE-SENTINEL",requestedById:id(8),otherRiderNames:["OTHER-SENTINEL"]}]},tenantSecret:"SECRET-SENTINEL"});
  }) as typeof fetch});
  const result=await service.history({showEarlier:true});
  assert.equal(result.outcome,"allowed");assert.equal(JSON.stringify(result).includes("SENTINEL"),false);assert.equal(JSON.stringify(result).includes("requestedById"),false);
  assert.equal(calls[0]!.path,`/v1/history/rider/${id(2)}?earlier=true`);
  assert.equal(calls[0]!.init.credentials,"same-origin");assert.equal(calls[0]!.init.cache,"no-store");assert.equal(calls[0]!.init.redirect,"error");
  assert.equal(new Headers(calls[0]!.init.headers).get("x-seats-ward"),id(1));
});

test("driver HTTP audience cannot select another driver or retain rider details",async()=>{
  // what_bug_this_catches: passing a browser-selected driver person ID as history authority.
  let path="";
  const service=createHistoryHttpService({tenantId:id(1),audience:{kind:"driver"},csrf:async()=>"csrf",fetch:(async(value)=>{
    path=String(value);return reply({outcome:"allowed",history:{kind:"driver",hasEarlier:false,rows:[{sunday:"2026-10-18",basis:"counted",partyCount:3,riderNames:["PRIVATE"],riderAddress:"PRIVATE"}]}});
  }) as typeof fetch});
  const result=await service.history({showEarlier:false});assert.equal(path,"/v1/history/driver");assert.equal(JSON.stringify(result).includes("PRIVATE"),false);
});

test("malformed or inaccessible HTTP history never becomes empty authorized success",async()=>{
  // what_bug_this_catches: storage/authorization/network failures preserving stale or fabricated history rows.
  for(const [value,status,outcome] of [[{},200,"unavailable"],[{outcome:"allowed",history:{kind:"rider",rows:[{...row,sunday:"2026-02-30"}],hasEarlier:false}},200,"unavailable"],[{},403,"refused"],[{},401,"refused"],[{},503,"unavailable"]] as const){
    const service=createHistoryHttpService({tenantId:id(1),audience:{kind:"rider",subjectId:id(2)},csrf:async()=>"csrf",fetch:(async()=>reply(value,status)) as typeof fetch});
    assert.deepEqual(await service.history({showEarlier:false}),{outcome});
  }
  const service=createHistoryHttpService({tenantId:id(1),audience:{kind:"driver"},csrf:async()=>"csrf",fetch:(async()=>{throw new Error("network");}) as typeof fetch});
  assert.deepEqual(await service.history({showEarlier:false}),{outcome:"unavailable"});
});

test("picker HTTP adapter keeps only eligible opaque tokens and rejects directory-capable responses",async()=>{
  // what_bug_this_catches: unminimized selector data or a search/directory fallback revealing unpaired members.
  let value:unknown={state:"list",search:false,directory:false,absentPersonDisclosed:false,leaderRoute:ASK_LEADERS,people:[{pairingId:id(4),label:"Noor — driver",sunday:"2026-10-18",role:"driver",personId:id(8),phone:"PRIVATE"}]};
  let path="";
  const service=createHistoryHttpService({tenantId:id(1),audience:{kind:"rider",subjectId:id(2)},csrf:async()=>"csrf",fetch:(async(v)=>{path=String(v);return reply(value);}) as typeof fetch});
  const result=await service.picker();assert.equal(result.state,"list");assert.equal(JSON.stringify(result).includes("personId"),false);assert.equal(JSON.stringify(result).includes("PRIVATE"),false);
  assert.equal(path,`/v1/history/picker/rider/${id(2)}`);
  value={state:"empty",text:NOBODY_YET,search:false,directory:false,leaderRoute:ASK_LEADERS};assert.equal((await service.picker()).state,"empty");
  value={state:"empty",text:NOBODY_YET,search:true,directory:true,leaderRoute:ASK_LEADERS};assert.equal((await service.picker()).state,"unavailable");
});

test("history block sends the selected token through canonical privacy command and reports pending protection",async()=>{
  // what_bug_this_catches: UI success preceding the real block command or inventing durable journal completion.
  let body:Record<string,unknown>|undefined,csrfCount=0;
  const service=createHistoryHttpService({tenantId:id(1),audience:{kind:"driver"},csrf:async()=>{csrfCount++;return"csrf";},fetch:(async(path,init)=>{
    assert.equal(path,"/v1/privacy/blocks");assert.equal(init?.method,"POST");assert.equal(init?.cache,"no-store");assert.equal(init?.redirect,"error");
    assert.equal(new Headers(init?.headers).get("x-seats-csrf"),"csrf");body=JSON.parse(String(init?.body));
    return reply({family:"committed",blockId:id(5),durability:"pending-reconciliation"});
  }) as typeof fetch});
  assert.deepEqual(await service.block({pairingId:id(4),commandId:id(6)}),{state:"pending-durable-reconciliation"});
  assert.deepEqual(body,{command_id:id(6),tenant_context:id(1),payload:{action:"create",selection_id:id(4),selection_source:"history"}});assert.equal(csrfCount,1);
});

test("history controller clears a real adapter result when the following HTTP authorization fails",async()=>{
  // what_bug_this_catches: restoring an old private history screen after current server access is revoked.
  let denied=false;
  const service=createHistoryHttpService({tenantId:id(1),audience:{kind:"rider",subjectId:id(2)},csrf:async()=>"csrf",fetch:(async()=>denied?reply({},403):reply({outcome:"allowed",history:{kind:"rider",hasEarlier:false,rows:[row]}})) as typeof fetch});
  const controller=createHistoryController(service,()=>{});await controller.refresh();assert.equal(controller.state.phase,"ready");
  denied=true;await controller.refresh();assert.equal(controller.state.phase,"refused");assert.equal(controller.state.history,undefined);
});

test("audience and tenant selection are fixed at adapter creation and invalid IDs do no I/O",async()=>{
  // what_bug_this_catches: mutable shell configuration silently redirecting an in-flight old session into another ward.
  let calls=0,path="";
  const input={tenantId:id(1),audience:{kind:"rider" as const,subjectId:id(2)},csrf:async()=>"csrf",fetch:(async(value)=>{calls++;path=String(value);return reply({});}) as typeof fetch};
  const service=createHistoryHttpService(input);input.tenantId=id(8);input.audience.subjectId=id(9);await service.history({showEarlier:false});assert.equal(path,`/v1/history/rider/${id(2)}`);
  assert.throws(()=>createHistoryHttpService({...input,tenantId:"invalid"}));assert.throws(()=>createHistoryHttpService({...input,audience:{kind:"rider",subjectId:"invalid"}}));assert.equal(calls,1);
});

for(const kind of ["rider","driver"] as const){
  test(`${kind} HTTP picker refuses same-role choices for its fixed audience`,async()=>{
    // what_bug_this_catches: RV18/0562 P2. A rider must never be offered a fellow
    // rider token, and a driver must never be offered a fellow driver token.
    let role:"rider"|"driver"=kind;
    const service=createHistoryHttpService({tenantId:id(1),audience:kind==="driver"?{kind}:{kind,subjectId:id(2)},csrf:async()=>"csrf",fetch:(async()=>reply({state:"list",search:false,directory:false,absentPersonDisclosed:false,leaderRoute:ASK_LEADERS,people:[{pairingId:id(4),label:"Synthetic choice",sunday:"2026-10-18",role}]})) as typeof fetch});
    assert.deepEqual(await service.picker(),{state:"unavailable"});
    role=kind==="rider"?"driver":"rider";
    assert.equal((await service.picker()).state,"list");
  });
}
