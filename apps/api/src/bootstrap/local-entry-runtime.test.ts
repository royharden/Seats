/** EXTERNAL fetch injection only. Pool below always throws: no internal DB/session success. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import Fastify from "fastify";
import type { Pool } from "pg";
import { createLocalEntryRuntime, createBoundedMockTransport, parseLocalEntryPolicy, deriveEntryRateSecret } from "./local-entry-runtime.ts";
import { buildApp } from "./routes.ts";
import { applyResponsePolicies } from "../platform/http.ts";
import { SessionUnavailable } from "../platform/canonical-session.ts";
const url="http://127.0.0.1:20299/messages",phone="+12025550131";
const fixtureSecret="D43 fixture secret exclusively in focused tests 2026";
function policy(){const budget=()=>({contact:{maximum:4,windowMs:60000},origin:{maximum:8,windowMs:60000},principal:{maximum:4,windowMs:60000}});return {mode:"local-mock",sinkURL:url,syntheticPhones:[phone],capacity:2,timeoutMs:100,maxAckBytes:256,expiresInMs:60000,maxAttempts:3,claimTtlMs:10000,budgets:{"phone-start":budget(),"phone-verify":budget(),"email-start":budget(),"email-verify":budget()}};}
const external=(fn:(url:string,init:RequestInit)=>Promise<Response>)=>fn as typeof fetch;
function response(text='{"id":"c4300000-0000-4000-8000-000000000099","delivery":"mock"}',patch:Partial<Response>={}):Response {
 const base=new Response(text,{status:201});return {status:base.status,redirected:false,url,headers:base.headers,body:base.body,...patch} as Response;
}
const forbiddenFetch=external(async()=>{throw Error("unexpected actual delivery");});
function inputs(){let connections=0;const pool={connect:async()=>{connections++;throw Error("private pool unavailable");},query:async()=>{throw Error("No query authorized");}} as unknown as Pool;
 const clock={now:()=>new Date("2026-10-15T05:00:00Z")};
 const config={environment:"local" as const,authSecret:fixtureSecret,publicBaseUrl:"http://127.0.0.1:20201"};
 return {pool,clock,config,policyJSON:JSON.stringify(policy()),fetch:forbiddenFetch,connections:()=>connections};}
test("strict explicit nonsecret policy refuses missing, unknown, invalid and live settings",()=>{
 const source=policy();const frozen=parseLocalEntryPolicy(JSON.stringify(source));
 assert.ok(Object.isFrozen(frozen));assert.ok(Object.isFrozen(frozen.syntheticPhones));assert.ok(Object.isFrozen(frozen.budgets["phone-start"].contact));
 for(const key of Object.keys(source)){const bad={...source};delete (bad as Record<string,unknown>)[key];assert.throws(()=>parseLocalEntryPolicy(JSON.stringify(bad)));}
 for(const bad of [{...source,secret:"private"},{...source,timeoutMs:0},{...source,maxAckBytes:Infinity},{...source,mode:"production"},{...source,syntheticPhones:["+12025550200"]},{...source,sinkURL:"https://remote.invalid/messages"},{...source,budgets:{}}])assert.throws(()=>parseLocalEntryPolicy(JSON.stringify(bad)),/^Error: Local account entry configuration unavailable\.$/);
 assert.throws(()=>parseLocalEntryPolicy("private invalid JSON"),/^Error: Local account entry configuration unavailable\.$/);
 // The Compose stack's own sink service is the one non-loopback host a local policy may name.
 assert.equal(parseLocalEntryPolicy(JSON.stringify({...source,sinkURL:"http://sink:3202/messages"})).sinkURL,"http://sink:3202/messages");
 for(const sinkURL of ["http://sink.example.org/messages","http://localhost:3202/messages","http://api:3202/messages"])assert.throws(()=>parseLocalEntryPolicy(JSON.stringify({...source,sinkURL})));
});
test("rate key is 32-byte domain-separated HMAC of actual provided authSecret",()=>{
 const key=deriveEntryRateSecret(fixtureSecret);assert.equal(key.byteLength,32);
 assert.deepEqual(Buffer.from(key),createHmac("sha256",fixtureSecret).update("seats:local-entry:rate-key:v1").digest());
 assert.notDeepEqual(key,deriveEntryRateSecret(fixtureSecret+"different"));assert.throws(()=>deriveEntryRateSecret("short"));
});
test("real canonical constructors run without connection; capture same config and deny legacy sender",async()=>{
 const i=inputs();const runtime=createLocalEntryRuntime(i);
 assert.equal(i.connections(),0);assert.equal(runtime.auth.options.secret,fixtureSecret);assert.equal(runtime.auth.options.baseURL,i.config.publicBaseUrl);
 assert.equal(runtime.auth.options.advanced?.useSecureCookies,false);assert.equal(typeof runtime.sessionResolver.current,"function");
 assert.equal(typeof runtime.entry.service.verify,"function");assert.ok(Object.isFrozen(runtime));assert.ok(Object.isFrozen(runtime.entry));
 i.config.authSecret="mutated";i.config.publicBaseUrl="https://remote.invalid";i.clock.now=()=>new Date(NaN);i.fetch=external(async()=>{throw Error("changed");});
 assert.equal(runtime.auth.options.secret,fixtureSecret);assert.equal(runtime.auth.options.baseURL,"http://127.0.0.1:20201");
 // Real canonical resolver acquisition fails: never a null/anonymous fallback or synthetic identity.
 await assert.rejects(runtime.sessionResolver.resolve(new Headers()),SessionUnavailable);assert.equal(i.connections(),1);
 const authSource=readFileSync(new URL("./local-entry-runtime.ts",import.meta.url),"utf8");assert.match(authSource,/Legacy OTP delivery unavailable/);
});
test("production mock and unknown environment refuse before canonical construction or DB",()=>{
 for(const env of ["production","staging"]){const i=inputs();assert.throws(()=>createLocalEntryRuntime({...i,config:{...i.config,environment:env as "production"}}));assert.equal(i.connections(),0);}
 const i=inputs();const runtime=createLocalEntryRuntime({...i,config:{...i.config,environment:"test",publicBaseUrl:"https://127.0.0.1:20201"}});assert.equal(runtime.auth.options.advanced?.useSecureCookies,true);
});
test("bounded actual-fetch adapter selects privacy options and returns only parsed mock ACK",async()=>{
 let called=0;const transport=createBoundedMockTransport(external(async(target,init)=>{called++;assert.equal(target,url);assert.equal(init.redirect,"error");assert.equal(init.credentials,"omit");assert.equal(init.cache,"no-store");assert.equal(init.referrerPolicy,"no-referrer");assert.ok(init.signal instanceof AbortSignal);return response();}),policy());
 const r=await transport(url,{method:"POST",body:"synthetic external payload",redirect:"follow"});assert.equal(called,1);assert.equal(r.status,201);assert.deepEqual(await r.json(),{id:"c4300000-0000-4000-8000-000000000099",delivery:"mock"});
});
test("transport rejects redirect, mismatched URL, excess bytes, invalid JSON and private errors neutrally",async()=>{
 for(const make of [()=>response(undefined,{redirected:true}),()=>response(undefined,{url:"https://remote.invalid/messages"}),()=>response("x".repeat(257)),()=>response("{}",{headers:new Headers({"content-length":"257"})}),()=>response("private invalid JSON"),()=>{throw Error("private-code-secret");}]){
  let calls=0;const transport=createBoundedMockTransport(external(async()=>{calls++;return make();}),policy());
  await assert.rejects(transport(url,{}),/^Error: Local mock delivery unavailable\.$/);assert.equal(calls,1);
 }
 const transport=createBoundedMockTransport(forbiddenFetch,policy());await assert.rejects(transport("https://remote.invalid/messages",{}));
});
test("single deadline covers both pending fetch and stalled ACK body, cancels external work",async()=>{
 for(const phase of ["headers","body"]){let signal:AbortSignal|undefined,cancelled=false;
  const transport=createBoundedMockTransport(external(async(_u,init)=>{signal=init.signal!;
   if(phase==="headers")return new Promise<Response>(()=>{});
   const body=new ReadableStream<Uint8Array<ArrayBuffer>>({pull(){return new Promise(()=>{});},cancel(){cancelled=true;}});
   return response(undefined,{body});
  }),{timeoutMs:15,maxAckBytes:256});
  await assert.rejects(transport(url,{}),/^Error: Local mock delivery unavailable\.$/);assert.equal(signal?.aborted,true);if(phase==="body")assert.equal(cancelled,true);
 }
});
test("non-201 response never reads ACK; transport selected policy survives caller mutation",async()=>{
 let reads=0,status=400;const p={timeoutMs:100,maxAckBytes:10};
 const transport=createBoundedMockTransport(external(async()=>status===400?response("private body",{status,body:new ReadableStream({pull(){reads++;}})}):response("x".repeat(11))),p);
 p.timeoutMs=1;p.maxAckBytes=999;const r=await transport(url,{});assert.equal(r.status,400);assert.equal(await r.json(),null);assert.ok(reads<=1);
 status=201;await assert.rejects(transport(url,{}));
});
test("actual build binds gate to SAME canonical app auth and registers entry exactly once",async()=>{
 const i=inputs(),runtime=createLocalEntryRuntime(i);let seen:unknown;let mounts=0;
 const app=await buildApp({...i,...runtime,publicOrigin:i.config.publicBaseUrl,requiredMigrations:[],entry:{service:runtime.entry.service,bindRateGate:auth=>{seen=auth;mounts++;return runtime.entry.bindRateGate(auth);}}});
 try{await app.ready();assert.equal(seen,app.seatsAuth);assert.equal(mounts,1);
  assert.ok(app.hasRoute({method:"POST",url:"/v1/demand/requests"}));
  assert.ok(app.hasRoute({method:"GET",url:"/v1/demand/occurrences"}));
  const occurrences=await app.inject({method:"GET",url:"/v1/demand/occurrences?from=2026-10-18&to=2026-10-18",headers:{"x-seats-ward":"d4500000-0000-4000-8000-000000000002"}});
  assert.equal(occurrences.statusCode,503);assert.deepEqual(occurrences.json(),{error:"unavailable"});assert.equal(occurrences.headers["set-cookie"],undefined);
  assert.ok(app.hasRoute({method:"GET",url:"/v1/demand/requests/:requestId"}));
  const ownStatus=await app.inject({method:"GET",url:"/v1/demand/requests/d4500000-0000-4000-8000-000000000001",headers:{"x-seats-ward":"d4500000-0000-4000-8000-000000000002"}});
  assert.equal(ownStatus.statusCode,503);assert.deepEqual(ownStatus.json(),{error:"unavailable"});assert.equal(ownStatus.headers["set-cookie"],undefined);
  assert.ok(app.hasRoute({method:"POST",url:"/v1/account-entry/start"}));assert.ok(app.hasRoute({method:"POST",url:"/v1/account-entry/verify"}));
  assert.ok(app.hasRoute({method:"GET",url:"/v1/people/:personId/facts"}));assert.ok(app.hasRoute({method:"POST",url:"/v1/claims"}));
  const r=await app.inject({method:"POST",url:"/v1/account-entry/start",headers:{origin:i.config.publicBaseUrl,host:"127.0.0.1:20201"},payload:{flow:"signup",phone}});
  assert.equal(r.statusCode,503);assert.deepEqual(r.json(),{error:"entry_unavailable"});assert.equal(r.headers["set-cookie"],undefined);assert.doesNotMatch(r.body,/private|pool|stack|token/);
  const denied=await app.inject({method:"GET",url:"/v1/auth/get-session"});assert.equal(denied.statusCode,403);assert.equal(denied.headers["set-cookie"],undefined);
  const legacy=await app.inject({method:"GET",url:"/v1/claims"});assert.equal(legacy.statusCode,503);assert.deepEqual(legacy.json(),{error:"unavailable"});assert.equal(legacy.headers["set-cookie"],undefined);
  const malformed=await app.inject({method:"POST",url:"/v1/account-entry/verify",headers:{"content-type":"application/json"},payload:"{"});assert.equal(malformed.statusCode,400);assert.deepEqual(malformed.json(),{error:"entry_unavailable"});
 }finally{await app.close();}
});
test("foundation-only caller omits entry and gets no replacement or raw sign-in routes",async()=>{
 const i=inputs(),runtime=createLocalEntryRuntime(i);const app=await buildApp({...i,auth:runtime.auth,sessionResolver:runtime.sessionResolver,publicOrigin:i.config.publicBaseUrl,requiredMigrations:[]});
 try{await app.ready();assert.equal(app.hasRoute({method:"POST",url:"/v1/account-entry/start"}),false);assert.equal(app.hasRoute({method:"POST",url:"/v1/account-entry/verify"}),false);
  const r=await app.inject({method:"POST",url:"/v1/account-entry/start",payload:{phone}});assert.equal(r.statusCode,404);assert.equal(r.headers["set-cookie"],undefined);
 }finally{await app.close();}
});
test("root neutral 503 is specific to canonical SessionUnavailable; other errors stay neutral500 and logs omit exception",async()=>{
 const lines:string[]=[];const app=Fastify({logger:{stream:{write:s=>{lines.push(s);}}}});applyResponsePolicies(app);
 app.get("/canonical",()=>{throw new SessionUnavailable();});app.get("/other",()=>{throw Object.assign(Error("private-OTP-token"),{statusCode:503});});
 app.get("/local-error",{errorHandler:(_e,_q,r)=>r.code(400).send({leak:"private-OTP-token"})},()=>{throw Error("private-OTP-token");});
 app.get("/private",(_q,r)=>r.header("cache-control","no-store, private").send({ok:true}));
 try{const a=await app.inject("/canonical"),b=await app.inject("/other"),c=await app.inject("/private"),d=await app.inject("/local-error");assert.equal(a.statusCode,503);assert.deepEqual(a.json(),{error:"unavailable"});assert.equal(b.statusCode,500);assert.deepEqual(b.json(),{error:"internal"});assert.equal(d.statusCode,500);assert.deepEqual(d.json(),{error:"internal"});assert.equal(c.headers["cache-control"],"no-store, private");assert.doesNotMatch(lines.join(""),/private-OTP-token|stack|Session storage/);
 }finally{await app.close();}
});
test("main source requires policy and actual constructors without importing or executing listener",()=>{
 const main=readFileSync(new URL("./main.ts",import.meta.url),"utf8");assert.match(main,/if\(!policyJSON\)throw/);assert.match(main,/createLocalEntryRuntime\(\{pool,clock,config,policyJSON,fetch:globalThis.fetch\}\)/);assert.match(main,/buildApp\(\{ pool, clock, auth, sessionResolver, entry,/);assert.doesNotMatch(main,/otpSender|SINK_URL|Seats sign-in code/);
});
