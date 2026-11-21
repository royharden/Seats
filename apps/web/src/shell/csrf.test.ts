import assert from "node:assert/strict";
import {test,beforeEach} from "node:test";
import {csrfToken,configureApi,resetApiState} from "./api.ts";
import {currentSession,signIn,signOut} from "./session.ts";
beforeEach(()=>{signOut();resetApiState();});
test("aborted consumer never obtains even a cached token",async()=>{
 signIn("ward-a");let count=0;
 configureApi({fetch:async(_path,init)=>{count++;assert.equal(init.credentials,"same-origin");assert.equal(init.cache,"no-store");return new Response('{"csrfToken":"test-token"}');}});
 assert.equal(await csrfToken(),"test-token");const controller=new AbortController();controller.abort();assert.equal(await csrfToken(controller.signal),null);assert.equal(count,1);
});
test("abort during response body cannot cache stale CSRF for a later consumer",async()=>{
 signIn("ward-a");const controller=new AbortController();
 configureApi({fetch:async(_path,init)=>{assert.equal(init.signal,controller.signal);return {ok:true,json:async()=>{controller.abort();return {csrfToken:"old-token"};}} as Response;}});
 assert.equal(await csrfToken(controller.signal),null);
 configureApi({fetch:async()=>new Response('{"csrfToken":"new-token"}')});assert.equal(await csrfToken(),"new-token");
});
test("ward change during body discards previous generation token",async()=>{
 signIn("ward-a");configureApi({fetch:async()=>({ok:true,json:async()=>{signIn("ward-b");return {csrfToken:"old-token"};}} as Response)});
 assert.equal(await csrfToken(),null);
});

test("same-generation401/403 clears session and notifies every subscribed view",async()=>{
 for(const status of [401,403]){signIn("ward-a");configureApi({fetch:async()=>new Response('{}',{status})});assert.equal(await csrfToken(),null);assert.deepEqual(currentSession(),{signedIn:false});}
});
test("stale and aborted old403 cannot clear the replacement session",async()=>{
 for(const abort of [false,true]){resetApiState();signIn("ward-a");const controller=new AbortController();configureApi({fetch:async()=>{if(abort)controller.abort();else signIn("ward-b");return new Response('{}',{status:403});}});assert.equal(await csrfToken(controller.signal),null);assert.deepEqual(currentSession(),{signedIn:true,tenantId:abort?"ward-a":"ward-b"});}
});
test("network503 remains unavailable without claiming session revocation",async()=>{
 signIn("ward-a");configureApi({fetch:async()=>new Response('{}',{status:503})});assert.equal(await csrfToken(),null);assert.deepEqual(currentSession(),{signedIn:true,tenantId:"ward-a"});
});
