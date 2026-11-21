import assert from "node:assert/strict";
import {test} from "node:test";
import type {Pool} from "pg";
import {composeAccountEntry} from "./account-entry-service.ts";
function fixture(unavailable=false){
 const events:string[]=[];let sends=0;
 const pool={async connect(){events.push("connect");if(unavailable)throw Error("private connection detail");return{
 async query(sql:string,p:unknown[]=[]){events.push(sql.includes("seats_lock_entry")?"lock":sql.includes("identity_user")?"identity":sql.includes("entry:persist")?"persist":sql);
 return {rows:sql.includes("seats_lock_entry")?[{locked:true}]:sql.includes("entry:persist")?[{challenge_id:p[0]}]:[]};},release(){events.push("release");}};}} as unknown as Pool;
 const entry=composeAccountEntry({pool,secret:"synthetic-test-secret-only",publicOrigin:"http://127.0.0.1",secureCookies:false,otp:{async sendOtp(){throw Error("raw OTP must not run");}}},
 {async sendOtp(){sends++;return "sent";},async verifyProof(){return {kind:"invalid"};}},
 {now:()=>new Date("2026-10-15T00:00:00Z"),expiresInMs:300000,maxAttempts:3,claimTtlMs:10000});
 return{entry,events,sends:()=>sends};
}
test("unknown sign-in persists only suppressed challenge under canonical locks and returns no identity or cookie",async()=>{
 const f=fixture();const result=await f.entry.begin({flow:"signin",phone:"+15555550101"});assert.ok(result);assert.deepEqual(Object.keys(result).sort(),["challengeId","status"]);assert.equal(result.status,"code-requested");assert.match(result.challengeId,/^[0-9a-f-]{36}$/);assert.equal(f.sends(),0);
 assert.ok(f.events.indexOf("lock")<f.events.indexOf("identity"));assert.equal(f.events.filter(x=>x==="COMMIT").length,2);assert.equal(f.events.filter(x=>x==="release").length,2);
});
test("entry connection failure stays neutral and never exposes internal exception or invokes raw signup",async()=>{
 const f=fixture(true);const result=await f.entry.begin({flow:"signup",phone:"+15555550101"});assert.ok(result);assert.equal(result.status,"code-requested");assert.deepEqual(Object.keys(result).sort(),["challengeId","status"]);assert.equal(f.sends(),0);
});
test("invalid phone or flow is refused before any connection or provider work",async()=>{
 const f=fixture();assert.equal(await f.entry.begin({flow:"signin",phone:"invalid"}),null);assert.deepEqual(f.events,[]);assert.equal(f.sends(),0);
});
