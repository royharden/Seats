import assert from "node:assert/strict";
import { test } from "node:test";
import type { FastifyInstance } from "fastify";
import { registerLateRoutes,type LateRouteAuth } from "./index.ts";
import { scriptedDb, ids } from "../../../../../packages/domain/late/src/postgres.fixture.ts";

// Actual Fastify router, synthetic auth and SQL transports; no listener/cookie/DB proof.
import fastify from "fastify";
import type {Pool} from "pg";
import {createCanonicalSessionResolver} from "../../platform/canonical-session.ts";
import {createAuthContext} from "../../platform/session.ts";
import type {SeatsAuth} from "../../bootstrap/auth.ts";
import { authorizeCurrentPurpose, recheckCurrentPurpose, type CurrentPurposeGrant } from "../../../../../packages/domain/auth/src/current-purpose.ts";
function fixture(canonical=false) {
  const sql = scriptedDb(); const app = fastify();
  const auth = { signedIn: true, csrf: true, credentialCurrent:true, phoneCurrent:true, revokeAfterPreflight:false, currentReads:0 };
  let authority:LateRouteAuth={ async session() { if(auth.revokeAfterPreflight)auth.credentialCurrent=false;return auth.signedIn ? { userId: ids.actor, sessionId: ids.session } : null; },
      async currentSession(){auth.currentReads++;return auth.signedIn&&auth.credentialCurrent&&auth.phoneCurrent?{userId:ids.actor,sessionId:ids.session}:null;},
      async ward(){return auth.signedIn&&auth.credentialCurrent&&auth.phoneCurrent?{ok:true,actor:{actorId:ids.actor,tenantId:ids.tenant,capabilities:["member"]}}:{ok:false,status:403,body:{family:"forbidden"}};},
      csrfAllows() { return auth.csrf; } };
  if(canonical){
    const sdk={options:{session:{deferSessionRefresh:true,cookieCache:{enabled:false}}},api:{getSession:async()=>Response.json({session:{id:ids.session,userId:ids.actor,token:"synthetic-original"},user:{id:ids.actor}})}} as unknown as SeatsAuth;
    const canonicalPool={async connect(){const client=await sql.pool.connect();return {query:(query:string|{text:string},args?:readonly unknown[])=>client.query(typeof query==="string"?query:query.text,args),release:(error?:Error)=>client.release(!!error)};}};
    const resolver=createCanonicalSessionResolver({pool:canonicalPool as unknown as Pool,makeAuth:()=>sdk});
    const actual=createAuthContext({auth:sdk,resolver,publicOrigin:"http://seats.test",secret:"synthetic-canonical-secret"});
    authority={...actual,async session(request){const identity=await actual.session(request);if(auth.revokeAfterPreflight)sql.state.sessionToken="rotated-after-sdk";return identity;}};
  }
  registerLateRoutes(app, { pool: sql.pool, validator: sql.validator, publication: sql.publication, changes: sql.changes,auth:authority });
  const payload = { command_id: ids.command, tenant_context: ids.tenant, expected_version: 19,
    payload: { prompt_id: ids.prompt, offer_version: 3, input_version: 7, progress_version: 2, occurrence_revision: 4 } };
  const url = `/v1/late/occurrences/${ids.occurrence}/offers/${ids.offer}/accept`;
  return { sql, app, auth, payload, url, authority };
}

for (const reason of ["session", "csrf"] as const) {
  test(`actual Fastify late mount refuses missing ${reason} before scriptedSQL`, async () => {
    const f = fixture();
    if (reason === "session") f.auth.signedIn = false; else f.auth.csrf = false;
    try {
      const response = await f.app.inject({ method: "POST", url: f.url, payload: f.payload });
      assert.equal(response.statusCode, 403); assert.deepEqual(response.json(), { family: "forbidden" });
      assert.equal(response.headers["cache-control"], "no-store"); assert.equal(f.sql.calls.length, 0);
    } finally { await f.app.close(); }
  });
}

test("actual Fastify late mount uses canonical envelope and SQL-derived sender; body cannot supply authority/digest/time", async () => {
  const f = fixture();
  try {
    const response = await f.app.inject({ method: "POST", url: f.url, payload: {
      ...f.payload, actorId: ids.otherRequest, payloadDigest: "spoof", receiptAt: "past",
      payload: { ...f.payload.payload, actorId: ids.otherRequest, now: "past" },
    } });
    assert.equal(response.statusCode, 200); assert.equal(response.json().family, "committed");
    assert.equal(response.json().visible.driverId, ids.actor);
    assert.equal(f.sql.data().wins, 1); assert.equal(response.headers["cache-control"], "no-store");
    assert.ok(f.auth.currentReads>1);
    assert.equal(f.sql.calls.some(c=>c.sql.includes("FOR SHARE OF s")),false,"no SQL sessionId-only fallback");
  } finally { await f.app.close(); }
});

test("same session ID cannot survive original credential rotation or verified-phone loss",async()=>{
  for(const kind of ["rotation","phone"] as const){const f=fixture();try{
    if(kind==="rotation")f.auth.revokeAfterPreflight=true;else f.auth.phoneCurrent=false;
    const response=await f.app.inject({method:"POST",url:f.url,payload:f.payload});
    assert.equal(response.statusCode,403);assert.equal(f.sql.data().wins,0);assert.deepEqual(f.sql.data().outboxes,[]);
    assert.equal(f.sql.calls.some(c=>c.sql.includes("late:occurrence")),false);
  }finally{await f.app.close();}}
});
test("actual canonical resolver closure retains private credential and rejects same-ID rotation",async()=>{
  for(const rotated of [false,true]){const f=fixture(true);f.auth.revokeAfterPreflight=rotated;try{
    const headers={host:"seats.test",origin:"http://seats.test","x-seats-csrf":""};
    // AuthContext token is deterministic over the session; the test needs no cookie/token secret output.
    const {createHmac}=await import("node:crypto");headers["x-seats-csrf"]=createHmac("sha256","synthetic-canonical-secret").update(`seats-csrf:${ids.session}`).digest("base64url");
    const response=await f.app.inject({method:"POST",url:f.url,payload:f.payload,headers});
    assert.equal(response.statusCode,rotated?403:200,JSON.stringify({response:response.json(),queries:f.sql.calls.map(c=>c.sql).slice(-25)}));assert.equal(f.sql.data().wins,rotated?0:1);
    assert.ok(f.sql.calls.some(c=>c.sql.includes("seats_lock_entry_challenges")));
    const rowReads=f.sql.calls.filter(c=>c.sql.includes("session:current"));assert.ok(rowReads.length>=2);
    assert.ok(rowReads.every(c=>c.args[2]==="synthetic-original"),"all rechecks use original private credential, never rotated ID alone");
  }finally{await f.app.close();}}
});

test("actual Fastify late mount rejects header/envelope disagreement before SQL", async () => {
  const f = fixture();
  try {
    const response = await f.app.inject({ method: "POST", url: f.url, payload: f.payload,
      headers: { "x-seats-ward": ids.otherRequest } });
    assert.equal(response.statusCode, 422); assert.equal(f.sql.calls.length, 0);
    assert.deepEqual(response.json(), { error: "invalid_request" });
  } finally { await f.app.close(); }
});

test("actual Fastify late mount binds the event revision separately from tenant/input versions", async () => {
  const f = fixture(); f.sql.state.revision = 5;
  try {
    const response = await f.app.inject({ method: "POST", url: f.url, payload: f.payload });
    assert.equal(response.statusCode, 200); assert.equal(response.json().family, "version_conflict");
    assert.equal(f.sql.data().wins, 0); assert.deepEqual(f.sql.data().outboxes, []);
  } finally { await f.app.close(); }
});

test("actual Fastify late mount never serializes unexpected SQL errors or uncertain effects", async () => {
  const f = fixture(); f.sql.state.failTag = "late:offers";
  try {
    const response = await f.app.inject({ method: "POST", url: f.url, payload: f.payload });
    assert.equal(response.statusCode, 503); assert.deepEqual(response.json(), { family: "temporarily_unavailable" });
    assert.equal(response.headers["cache-control"], "no-store");
    assert.equal(response.body.includes("late:offers"), false);
  } finally { await f.app.close(); }
});

test("actual Fastify cancellation mount accepts one explicit direction and retains receipt/grant/held intent scope", async () => {
  const f = fixture();
  try {
    const response = await f.app.inject({ method: "POST", url: `/v1/late/occurrences/${ids.occurrence}/changes`,
      payload: { command_id: ids.command, tenant_context: ids.tenant, expected_version: 19,
        payload: { kind: "cancel_request", request_id: ids.request, direction: "outbound", input_version: 7, occurrence_revision: 4 } } });
    assert.equal(response.statusCode, 200); assert.equal(response.json().family, "committed");
    assert.deepEqual(f.sql.data().revoked, [ids.assignment]); assert.deepEqual(f.sql.data().held, [ids.assignment]);
    assert.equal(response.headers["cache-control"], "no-store");
  } finally { await f.app.close(); }
});

// what_bug_this_catches: reconstructing a Tx facade at every current-source read
// breaks the private identity binding of a still-current, same-transaction grant.
// This uses the actual grant/recheck implementation with scripted SQL, not PG.
test("late source rechecks preserve same-Tx purpose capability before publication", async () => {
  const f = fixture();
  const ward = f.authority.ward;
  const purpose = { tenantId: ids.tenant, occurrenceId: ids.occurrence, purpose: "offer-own" as const };
  let grant: Readonly<CurrentPurposeGrant> | undefined;
  let reads = 0;
  let rechecked = false;
  f.authority.ward = async (tx, request, tenant) => {
    reads++;
    if (reads === 1) {
      const authorized = await authorizeCurrentPurpose(tx, { userId: ids.actor, sessionId: ids.session }, purpose);
      assert.equal(authorized.ok, true);
      if (authorized.ok) grant = authorized.grant;
    } else if (reads === 2) {
      assert.ok(grant);
      rechecked = await recheckCurrentPurpose(tx, grant, purpose);
      assert.equal(rechecked, true, "same live transaction must preserve its private grant identity");
    }
    return ward(tx, request, tenant);
  };
  try {
    const response = await f.app.inject({ method: "POST", url: f.url, payload: f.payload });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().family, "committed");
    assert.equal(rechecked, true);
    assert.equal(f.sql.data().wins, 1);
  } finally { await f.app.close(); }
});
