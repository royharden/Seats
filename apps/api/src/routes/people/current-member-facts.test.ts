/** Same-Tx server seam with scripted auth and SQL boundaries; no PostgreSQL/browser proof. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Tx } from "@seats/db";
import type { FastifyRequest } from "fastify";
import { readAuthenticatedCurrentMemberFacts, type CurrentMemberAuth } from "./current-member-facts.ts";

const PERSON = "10000000-0000-4000-8000-000000000011";
const OTHER = "10000000-0000-4000-8000-000000000012";
const WARD = "10000000-0000-4000-8000-000000000001";
const actor = { actorId: PERSON, tenantId: WARD, capabilities: ["member"] };
const clock = { now: () => new Date("2026-10-10T02:00:00.000Z") };

function harness() {
  const state = { session: true, csrf: true, member: true, queries: [] as string[], sessionReads: 0, wards: 0,
    contextSet: false, household: true, current:true,currentReads:0,currentIdentity:null as {userId:string;sessionId:string}|null };
  let readStart=0;
  const tx: Tx = { async query<T extends Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
    state.queries.push(sql);
    let rows: unknown[];
    if (sql.includes("seats_set_context")) { assert.deepEqual(params.slice(0, 2), [WARD, PERSON]); state.contextSet = true; rows = []; }
    else {
      assert.ok(state.contextSet, "context must be set in this exact transaction before any facts");
      if (sql.includes("SELECT timezone FROM tenant")) rows = [{ timezone: "America/New_York" }];
      else if (sql.includes("AS tenant_id") && sql.includes("AS actor_id")) rows = [{ tenant_id: WARD, actor_id: PERSON }];
      else if (sql.includes("FROM membership")) rows = state.member ? [{ capabilities: ["member"] }] : [];
      else if (sql.includes("FROM tenant_stream")) rows = [{ version: 3 }];
      else if (sql.includes("FROM people_profile")) rows = [{ person_id: params[0], given_name: "Synthetic private name",
        birth_date: "1988-01-01", sex: "female", car_seat_need: "none", account_state: "claimed", message_language: "en",
        household_notices: true, created_by: PERSON, revision: 2 }];
      else if (sql.includes("FROM (SELECT 1) seed")) rows = [{ household_id: state.household ? "same-house" : "foreign-house",
        principal_household_id: "same-house", household: null, principal_household: null,
        guardian: [], guardian_accepted: false, contacts: [], consent: [] }];
      else throw new Error(`Unexpected query: ${sql}`);
    }
    return rows as T[];
  } };
  const auth: CurrentMemberAuth = {
    async session() { state.sessionReads++; return state.session ? { userId: "auth-user", sessionId: "server-cookie-session" } : null; },
    async currentSession(receivedTx) {
      state.currentReads++;assert.equal(receivedTx,tx,"current session fence uses supplied Tx before context/facts");
      assert.equal(state.queries.length,readStart,"no protected query precedes scripted current fence");
      const current=state.current?{userId:"current-auth-user",sessionId:"current-cookie-session"}:null;
      state.currentIdentity=current;return current;
    },
    csrfAllows(_request, session) { assert.equal(session?.sessionId, "server-cookie-session"); return state.csrf; },
    async ward(receivedTx, request, envelopeWard) {
      state.wards++; assert.equal(receivedTx, tx);
      const current=await auth.currentSession(receivedTx,request);
      if(!current)return {ok:false,status:403,body:{family:"forbidden"}};
      assert.equal(current,state.currentIdentity);assert.equal(current.userId,"current-auth-user");
      assert.equal(request.headers["x-seats-ward"], WARD);
      assert.equal(envelopeWard, WARD);
      return state.member ? { ok: true, actor } : { ok: false, status: 403, body: { family: "forbidden" } };
    },
  };
  const request = { headers: { "x-seats-ward": WARD }, body: { actorId: OTHER, authorityDate: "2000-01-01", sex: "male" } } as unknown as FastifyRequest;
  const read = (ids = [PERSON]) => {readStart=state.queries.length;return readAuthenticatedCurrentMemberFacts(tx, request, { auth, clock },
    { personIds: ids, occurrenceDate: "2026-10-11", tenantContext: WARD });};
  return { state, read };
}

test("server principal, ward date and same transaction ignore body actor/facts/date", async () => {
  // what_bug_this_catches: a browser's selected account or time becoming authorization.
  const h = harness(); const result = await h.read(); assert.ok(result.ok);
  assert.equal(result.value.principalId, PERSON);
  assert.equal(result.value.authorityDate, "2026-10-09", "ward-local date, not UTC October10");
  assert.equal(result.value.occurrenceDate, "2026-10-11");
  assert.equal(result.value.people[0]?.sex, "female");
  assert.equal(h.state.wards, 1);
  assert.doesNotMatch(JSON.stringify(result), /Synthetic private name/);
});

test("revoked cookie, failed CSRF and lost ward membership disclose no facts or SQL", async () => {
  // what_bug_this_catches: trusting previously authenticated caller labels after revocation.
  for (const field of ["session", "csrf", "member"] as const) {
    const h = harness(); h.state[field] = false;
    const result = await h.read(); assert.ok(!result.ok && result.family === "forbidden");
    assert.equal(h.state.queries.length, 0, field);
    assert.deepEqual(result, { ok: false, family: "forbidden", reason: "authority", message: "That is not available." });
  }
});

test("second call rechecks session and rejects authority loss, with positive current call control", async () => {
  const h = harness(); assert.equal((await h.read()).ok, true);
  h.state.session = false; h.state.queries.length = 0;
  assert.equal((await h.read()).ok, false);
  assert.equal(h.state.sessionReads, 2);
  assert.equal(h.state.queries.length, 0);
});

test("current fact reader denies foreign household after authenticated ward succeeds", async () => {
  const h = harness(); assert.equal((await h.read([OTHER])).ok, true);
  h.state.household = false;
  const result = await h.read([OTHER]); assert.ok(!result.ok && result.family === "not_found");
  assert.doesNotMatch(JSON.stringify(result), /foreign-house|Synthetic|10000000/);
});

test("required scripted currentSession revocation denies before context or facts, with positive current control",async()=>{
 const h=harness();assert.equal((await h.read()).ok,true);assert.equal(h.state.currentReads,1);
 assert.deepEqual(h.state.currentIdentity,{userId:"current-auth-user",sessionId:"current-cookie-session"});
 h.state.queries.length=0;h.state.current=false;
 const result=await h.read();assert.deepEqual(result,{ok:false,family:"forbidden",reason:"authority",message:"That is not available."});
 assert.equal(h.state.currentReads,2);assert.equal(h.state.currentIdentity,null);assert.equal(h.state.queries.length,0);
});
