import assert from "node:assert/strict";
import {test,beforeEach} from "node:test";
import {configureApi,endSession,resetApiState} from "./api.ts";
import {signIn,signOut,currentSession} from "./session.ts";
beforeEach(()=>{signOut();resetApiState();});
test("only acknowledged signedOut true reports server signout",async()=>{
 for(const status of [200,403,503]){signIn("ward-a");let posts=0;configureApi({fetch:async(path)=>{if(path.endsWith("csrf"))return new Response('{"csrfToken":"token"}');posts++;return new Response('{"signedOut":true}',{status});}});
  assert.deepEqual(await endSession(),{status:status===200?"signed-out":"unavailable"});assert.deepEqual(currentSession(),{signedIn:false});assert.equal(posts,1);
 }
});
test("uncertain network signout clears private page but reports unavailable without retry",async()=>{
 signIn("ward-a");let posts=0;configureApi({fetch:async(path)=>{if(path.endsWith("csrf"))return new Response('{"csrfToken":"token"}');posts++;throw Error("connection response lost");}});assert.deepEqual(await endSession(),{status:"unavailable"});assert.deepEqual(currentSession(),{signedIn:false});assert.equal(posts,1);
});
test("late signout response cannot erase the replacement session",async()=>{
 signIn("ward-a");configureApi({fetch:async(path)=>{if(path.endsWith("csrf"))return new Response('{"csrfToken":"token"}');signIn("ward-b");return new Response('{"signedOut":true}');}});assert.deepEqual(await endSession(),{status:"stale"});assert.deepEqual(currentSession(),{signedIn:true,tenantId:"ward-b"});
});
