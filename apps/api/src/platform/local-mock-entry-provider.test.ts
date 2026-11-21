/** Injected transport only: no sink/server/fetch/PG/internal-auth behavior is executed. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { EntryBinding } from "../../../../packages/domain/auth/src/entry-challenge-store.ts";
import { createLocalMockEntryProvider, type LocalMockProviderOptions, type MockSinkReply } from "./local-mock-entry-provider.ts";
const A="b5000000-0000-4000-8000-000000000001",B="b5000000-0000-4000-8000-000000000002",U="b5000000-0000-4000-8000-000000000003";
const phone="+12025550123",otherPhone="+12025550124",url="http://127.0.0.1:20299/messages";
const start=Date.parse("2026-10-15T05:00:00.000Z"),expires=new Date(start+60000).toISOString();
const binding=(patch:Partial<EntryBinding>={}):EntryBinding=>({challengeId:A,flow:"signup",phone,existingUserId:null,requestOtp:true,allowAccountCreation:true,expiresAt:expires,...patch});
function fixture(patch:Partial<LocalMockProviderOptions>={}){
 let at=start;const sent:{url:string;init:Readonly<RequestInit>;message:Record<string,unknown>}[]=[];
 const options:LocalMockProviderOptions={environment:"test",sinkURL:url,capacity:2,syntheticPhones:[phone,otherPhone],now:()=>new Date(at),transport:async(target,init)=>{
  const message=JSON.parse(String(init.body)) as Record<string,unknown>;sent.push({url:target,init,message});
  return{status:201,url:target,redirected:false,json:async()=>({id:B,delivery:"mock"})};
 },...patch};
 const provider=createLocalMockEntryProvider(options);
 return{provider,options,sent,advance:(ms:number)=>{at+=ms;},code:()=>String(sent.at(-1)!.message.body).match(/: ([0-9]{6})$/)![1]!};
}
test("actual crypto six-digit code goes only to explicit loopback mock sink contract",async()=>{
 const f=fixture();assert.equal(await f.provider.sendOtp(binding()),"sent");const s=f.sent[0]!;
 assert.equal(s.url,url);assert.equal(s.init.method,"POST");assert.equal(s.init.redirect,"error");assert.equal(s.init.credentials,"omit");assert.equal(s.init.cache,"no-store");
 assert.deepEqual({channel:s.message.channel,to:s.message.to,delivery:s.message.delivery,purpose:s.message.purpose},{channel:"sms",to:phone,delivery:"mock",purpose:"account-entry"});
 assert.match(f.code(),/^[0-9]{6}$/);assert.match(String(s.message.body),/MOCK OTP.*synthetic local fixture/);
 const proof=await f.provider.verifyProof(binding(),f.code());assert.deepEqual(proof,{kind:"verified",challengeId:A,flow:"signup",phone,existingUserId:null});
 assert.equal("code" in proof,false);assert.equal("allowAccountCreation" in proof,false);
});
test("known signin and signup preserve exact provider proof, no internal activation/identity mock",async()=>{
 const f=fixture();const b=binding({flow:"signin",existingUserId:U,allowAccountCreation:false});
 assert.equal(await f.provider.sendOtp(b),"sent");assert.deepEqual(await f.provider.verifyProof(b,f.code()),{kind:"verified",challengeId:A,flow:"signin",phone,existingUserId:U});
 assert.deepEqual(Object.keys(f.provider).sort(),["sendOtp","verifyProof"]);
});
test("unknown signin and suppressed or incoherent binding never send or prove",async()=>{
 const f=fixture();for(const b of[binding({flow:"signin",requestOtp:false,allowAccountCreation:false}),binding({flow:"signin",allowAccountCreation:false}),binding({requestOtp:false}),binding({allowAccountCreation:false})]){
  assert.equal(await f.provider.sendOtp(b),"failed");assert.notEqual((await f.provider.verifyProof(b,"123456")).kind,"verified");
 }assert.equal(f.sent.length,0);
});
test("wrong code, noncanonical code and unsent binding cannot verify",async()=>{
 const f=fixture();assert.equal((await f.provider.verifyProof(binding(),"123456")).kind,"invalid");await f.provider.sendOtp(binding());
 const wrong=String((Number(f.code())+1)%1000000).padStart(6,"0");
 for(const code of[wrong,"12345","1234567"," 123456",123456 as unknown as string])assert.equal((await f.provider.verifyProof(binding(),code)).kind,"invalid");
});
test("proof binds immutable challenge/flow/phone/user/flags/expiry, never another binding",async()=>{
 const f=fixture();const b=binding();await f.provider.sendOtp(b);const code=f.code();
 for(const changed of[binding({challengeId:B}),binding({phone:otherPhone}),binding({existingUserId:U,allowAccountCreation:false}),binding({flow:"signin",existingUserId:U,allowAccountCreation:false}),binding({expiresAt:new Date(start+61000).toISOString()}),binding({requestOtp:false}),binding({allowAccountCreation:false})]){
  assert.notEqual((await f.provider.verifyProof(changed,code)).kind,"verified");
 }assert.equal((await f.provider.verifyProof(b,code)).kind,"verified");
});
test("expired or exact-expiry code purges and cannot be resurrected by rewinding clock",async()=>{
 const f=fixture();await f.provider.sendOtp(binding());const code=f.code();f.advance(60000);
 assert.equal((await f.provider.verifyProof(binding(),code)).kind,"invalid");f.advance(-60000);assert.equal((await f.provider.verifyProof(binding(),code)).kind,"invalid");
});
test("expired unsent and malformed/no-zone expiry fail closed before transport",async()=>{
 const f=fixture();for(const expiry of[new Date(start).toISOString(),"not-date","2026-10-15T05:30:00"]){assert.equal(await f.provider.sendOtp(binding({expiresAt:expiry})),"failed");}assert.equal(f.sent.length,0);
});
test("durable PostgreSQL timestamp spelling with explicit timezone is supported exactly",async()=>{
 const f=fixture(),b=binding({expiresAt:"2026-10-15 05:01:00+00"});assert.equal(await f.provider.sendOtp(b),"sent");assert.equal((await f.provider.verifyProof(b,f.code())).kind,"verified");
});
test("finite capacity rejects without eviction and expiry frees space",async()=>{
 const f=fixture({capacity:1});await f.provider.sendOtp(binding());assert.equal(await f.provider.sendOtp(binding({challengeId:B})),"failed");assert.equal(f.sent.length,1);
 f.advance(60000);assert.equal(await f.provider.sendOtp(binding({challengeId:B,expiresAt:new Date(start+120000).toISOString()})),"sent");assert.equal(f.sent.length,2);
});
test("same exact sent binding is idempotent; conflicting binding cannot overwrite",async()=>{
 const f=fixture();await f.provider.sendOtp(binding());const code=f.code();assert.equal(await f.provider.sendOtp(binding()),"sent");assert.equal(await f.provider.sendOtp(binding({phone:otherPhone})),"failed");assert.equal(f.sent.length,1);assert.equal((await f.provider.verifyProof(binding(),code)).kind,"verified");
});
test("pending concurrent delivery cannot prove, repeat send or resurrect after expiry",async()=>{
 let finish!:(r:MockSinkReply)=>void;const f=fixture({transport:()=>new Promise(resolve=>{finish=resolve;})});
 const pending=f.provider.sendOtp(binding());assert.equal(await f.provider.sendOtp(binding()),"uncertain");assert.equal((await f.provider.verifyProof(binding(),"123456")).kind,"uncertain");
 f.advance(60000);finish({status:201,url,redirected:false,json:async()=>({id:B,delivery:"mock"})});assert.equal(await pending,"failed");assert.equal((await f.provider.verifyProof(binding(),"123456")).kind,"invalid");
});
test("failure, uncertain network/error/ack/redirect never establish verified proof",async()=>{
 for(const reply of[{status:400,url,redirected:false,json:async()=>({id:B,delivery:"mock"})},{status:500,url,redirected:false,json:async()=>({id:B,delivery:"mock"})},{status:302,url,redirected:true,json:async()=>({id:B,delivery:"mock"})},{status:201,url:"https://remote.invalid/messages",redirected:false,json:async()=>({id:B,delivery:"mock"})},{status:201,url,redirected:false,json:async()=>({id:B,delivery:"live"})},{status:201,url,redirected:false,json:async()=>{throw Error("private-code");}}]){
  const f=fixture({transport:async()=>reply});assert.notEqual(await f.provider.sendOtp(binding()),"sent");assert.notEqual((await f.provider.verifyProof(binding(),"123456")).kind,"verified");
 }
 const f=fixture({transport:async()=>{throw Error("private-provider-code-phone");}});assert.equal(await f.provider.sendOtp(binding()),"uncertain");assert.deepEqual(await f.provider.verifyProof(binding(),"123456"),{kind:"uncertain"});
});
test("injected transport redirect policy and URL safety refuse all remote endpoints/configuration",()=>{
 const good=fixture().options;for(const sinkURL of["https://vendor.invalid/messages","http://localhost:20299/messages","http://127.0.0.1:20299/other","http://user:pass@127.0.0.1:20299/messages","http://127.0.0.1:20299/messages?token=private","http://127.0.0.1:20299/messages#private"]){assert.throws(()=>createLocalMockEntryProvider({...good,sinkURL}),/configuration unavailable/);}
});
test("production/unknown environment, missing transport/clock/capacity and real phones refuse",()=>{
 const good=fixture().options;
 for(const patch of[{environment:"production"},{environment:"staging"},{capacity:0},{capacity:Infinity},{capacity:1.5},{transport:null},{now:null},{syntheticPhones:[]},{syntheticPhones:["+12025550200"]},{syntheticPhones:[phone,phone]}])assert.throws(()=>createLocalMockEntryProvider({...good,...patch} as LocalMockProviderOptions));
 assert.throws(()=>createLocalMockEntryProvider({...good,now:()=>new Date(NaN)}));
});
test("binding/config mutation during awaited transport cannot retarget proof or endpoint",async()=>{
 let finish!:(r:MockSinkReply)=>void,body="",target="";
 const f=fixture({transport:async(u,init)=>{target=u;body=String(init.body);return new Promise(resolve=>{finish=resolve;});}});
 const b=binding(),original={...b},pending=f.provider.sendOtp(b);b.phone=otherPhone;b.existingUserId=U;
 (f.options as {sinkURL:string}).sinkURL="https://remote.invalid/messages";
 finish({status:201,url,redirected:false,json:async()=>({id:B,delivery:"mock"})});assert.equal(await pending,"sent");
 const code=body.match(/: ([0-9]{6})"/)![1]!;assert.equal(target,url);assert.equal(JSON.parse(body).to,phone);
 assert.equal((await f.provider.verifyProof(original,code)).kind,"verified");assert.notEqual((await f.provider.verifyProof(b,code)).kind,"verified");
});
test("restart loses only external mock proof; it does not fabricate or restore internal auth",async()=>{
 const first=fixture();await first.provider.sendOtp(binding());const code=first.code();const restarted=fixture();assert.equal((await restarted.provider.verifyProof(binding(),code)).kind,"invalid");
});

// what_bug_this_catches: enqueue sends ISO expiry while real claim SQL returns
// expires_at::text; raw spellings previously rejected the correct external OTP.
test("SQL roundtrip expiry spelling preserves the same immutable instant and proof",async()=>{
 for(const spelling of ["2026-10-15 05:01:00+00","2026-10-15T01:01:00-04:00"]){
  const f=fixture();assert.equal(await f.provider.sendOtp(binding()),"sent");
  assert.equal((await f.provider.verifyProof(binding({expiresAt:spelling}),f.code())).kind,"verified");
 }
 const f=fixture(),iso=new Date(start+60001).toISOString();
 await f.provider.sendOtp(binding({expiresAt:iso}));
 assert.equal((await f.provider.verifyProof(binding({expiresAt:"2026-10-15 05:01:00.001+00"}),f.code())).kind,"verified");
});
test("canonical spelling does not let a different expiry instant reuse a proof",async()=>{
 const f=fixture();await f.provider.sendOtp(binding());
 for(const spelling of ["2026-10-15 05:01:00.001+00","2026-10-15T01:01:01-04:00"])
  assert.equal((await f.provider.verifyProof(binding({expiresAt:spelling}),f.code())).kind,"invalid");
 assert.equal((await f.provider.verifyProof(binding(),f.code())).kind,"verified");
});
