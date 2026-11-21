import assert from "node:assert/strict";
import {test} from "node:test";
import Fastify from "fastify";
import type {Pool} from "pg";
import type {AuthContext} from "../../platform/session.ts";
import {registerSignOutRoute} from "./sign-out.ts";
const identity={userId:"d4500000-0000-4000-8000-000000000001",sessionId:"d4500000-0000-4000-8000-000000000002"};
function fixture(options:{csrf?:boolean;commitLoss?:boolean;anonymous?:boolean;secure?:boolean}={}) {
 const events:string[]=[];let requestObject:unknown;
 const pool={connect:async()=>{events.push("connect");return {query:async(sql:string)=>{events.push(sql);
  if(sql.startsWith("DELETE"))return {rows:[{id:identity.sessionId}]};if(sql==="COMMIT"&&options.commitLoss)throw Error("private commit loss");return {rows:[]};},release:(destroy?:boolean)=>events.push(destroy?"destroy":"release")};}} as unknown as Pool;
 const auth={session:async(request:unknown)=>{requestObject=request;return options.anonymous?null:identity;},csrfAllows:()=>options.csrf!==false,currentSession:async(_tx:unknown,request:unknown)=>{assert.equal(request,requestObject);events.push("canonical-current-mutex");return options.anonymous?null:identity;}} as unknown as AuthContext;
 const app=Fastify();registerSignOutRoute(app,{pool,auth});
 return {app,events};
}
test("original credential fence precedes DELETE and success waits for confirmed commit",async()=>{
 const f=fixture();try{const r=await f.app.inject({method:"POST",url:"/v1/auth/sign-out",payload:{}});assert.equal(r.statusCode,200);assert.deepEqual(r.json(),{signedOut:true});
 assert.ok(f.events.indexOf("canonical-current-mutex")<f.events.findIndex(e=>e.startsWith("DELETE")));assert.ok(f.events.indexOf("COMMIT")<f.events.indexOf("release"));assert.equal(r.headers["set-cookie"],undefined);assert.equal(r.headers["cache-control"],"no-store, private");
 }finally{await f.app.close();}
});
test("lost COMMIT never reports success, emits cookies, retries or reuses unsafe client",async()=>{
 const f=fixture({commitLoss:true});try{const r=await f.app.inject({method:"POST",url:"/v1/auth/sign-out",payload:{}});assert.equal(r.statusCode,503);assert.deepEqual(r.json(),{error:"unavailable"});assert.equal(r.headers["set-cookie"],undefined);assert.equal(f.events.filter(x=>x==="COMMIT").length,1);assert.equal(f.events.filter(x=>x.startsWith("DELETE")).length,1);assert.ok(f.events.includes("destroy"));}finally{await f.app.close();}
});
test("CSRF or malformed body denial never acquires DB or expires cookie",async()=>{
 for(const payload of [{}, {sessionId:identity.sessionId}]){const f=fixture({csrf:false});try{const r=await f.app.inject({method:"POST",url:"/v1/auth/sign-out",payload});assert.ok([403,422].includes(r.statusCode));assert.deepEqual(f.events,[]);assert.equal(r.headers["set-cookie"],undefined);}finally{await f.app.close();}}
});
test("verified anonymous state has no session row or browser cookie effect",async()=>{
 const f=fixture({anonymous:true,secure:true});try{const r=await f.app.inject({method:"POST",url:"/v1/auth/sign-out",payload:{}});assert.equal(r.statusCode,200);assert.equal(f.events.some(e=>e.startsWith("DELETE")),false);assert.equal(r.headers["set-cookie"],undefined);}finally{await f.app.close();}
});

test("delayed signout response cannot erase a replacement browser cookie",async()=>{
 const f=fixture();try{
  // Model browser header application order, which precedes JS generation checks.
  const request=f.app.inject({method:"POST",url:"/v1/auth/sign-out",payload:{}});
  let jar="replacement-session-B";const response=await request;
  for(const value of ([] as string[]).concat(response.headers["set-cookie"]??[])) {
   if(/(?:^|,)\s*(?:__Secure-)?seats.session_token=/.test(value))jar=value.split(";",1)[0]!.split("=",2)[1]??"";
  }
  assert.equal(response.statusCode,200);assert.equal(jar,"replacement-session-B");assert.equal(response.headers["set-cookie"],undefined);
 }finally{await f.app.close();}
});
