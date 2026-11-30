/** Actual canonical resolver.current + purpose + repository + solver; SDK/PG
 * transports are scripted. This is source regression, not LOGIN/RLS/runtime. */
import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "pg";
import { createCanonicalSessionResolver, SessionUnavailable } from "../../../../apps/api/src/platform/canonical-session.ts";
import type { SeatsAuth } from "../../../../apps/api/src/bootstrap/auth.ts";
import { authorizeCurrentPurpose } from "../../auth/src/current-purpose.ts";
import { createSqlPublicationRepository, type PublicationSqlDependencies, type PublicationTx } from "../src/publication-sql.ts";
import { prepareSundayPlan } from "../src/sunday-publication.ts";
import { baseInput, matrixFrom } from "../../../../evals/matching/fixture.ts";
import type {HeldPublicationSupplyAccess} from "../src/producer-bindings.ts";
import { memberSessionRows } from "../../auth/test/member-session-fake.ts";
const id=(n:number)=>`10000000-0000-4000-8000-${String(n).padStart(12,"0")}`;
async function fixture(){
  const key={tenantId:id(3),occurrenceId:id(4)};
  const state={isolation:"read committed",token:"synthetic-private-binding",verified:true,input:9,proposals:0,strictReads:0,heldReads:0,wrongPurpose:false,changeDuringRead:false,queries:[] as string[]};
  const rowsFor=(sql:string,params:readonly unknown[]=[])=>{
    state.queries.push(sql);
    if(/^BEGIN ISOLATION LEVEL /i.test(sql)){state.isolation=sql.includes("REPEATABLE READ")?"repeatable read":"read committed";return [];}
    if(/^begin|^commit|^rollback/i.test(sql))return [];
    if(sql.includes("current_user AS actor"))return [{actor:"seats_app",login:"seats_app",isolation:state.isolation}];
    if(sql.includes("seats_lock_entry_challenges")||sql.includes("seats_lock_current_authority"))return [{locked:true}];
    if(sql.includes("session:current"))return state.verified&&params[2]===state.token?[{id:id(2),user_id:id(1),expires_at:"2099-01-01T00:00:00Z"}]:[];
    { const member=memberSessionRows(sql,params,{principalId:id(5),now:"2026-10-15T22:00:00Z",sessionExpiresAt:"2099-01-01T00:00:00Z"}); if(member)return member; }
    if(sql.includes("FROM identity_session"))return [{id:id(2),user_id:id(1),expires_at:"2099-01-01T00:00:00Z"}];
    if(sql==="SELECT clock_timestamp()::text AS at")return [{at:"2026-10-15T22:00:00Z"}];
    if(sql.includes("seats_authorize"))return [{person_id:id(5),tenant_id:key.tenantId,capabilities:["member","super-leader"]}];
    if(sql.includes("seats_set_context"))return [];
    if(sql.includes("FROM membership m"))return [{capabilities:["member","super-leader"],version:7,membership_revision:"1"}];
    if(sql.includes("AS tenant_id")&&sql.includes("AS actor_id"))return [{tenant_id:key.tenantId,actor_id:id(5)}];
    if(sql.includes("SELECT occurrence_id"))return [{occurrence_id:key.occurrenceId}];
    if(sql.includes("SELECT o.input_version"))return [{input_version:state.input,progress_version:0,revision:1,publication_revision:0,tenant_version:7,status:"scheduled",kind:"sunday",occurrence_date:"2026-10-18"}];
    if(sql==="SHOW transaction_isolation")return [{transaction_isolation:state.isolation}];
    if(sql.includes("pg_advisory_xact_lock")||sql.startsWith("SELECT request_id")||sql.startsWith("SELECT offer_id"))return [];
    if(sql.startsWith("INSERT INTO dispatch_proposal")){state.proposals++;return [];}
    throw Error(`Unexpected scripted SQL: ${sql}`);
  };
  const pool={async connect(){return {async query(q:string|{text:string},params?:unknown[]){return{rows:rowsFor(typeof q==="string"?q:q.text,params)};},release(){}};}};
  const resolver=createCanonicalSessionResolver({pool:pool as unknown as Pool,makeAuth:()=>({options:{session:{deferSessionRefresh:true,cookieCache:{enabled:false}}},api:{getSession:async()=>Response.json({session:{id:id(2),userId:id(1),token:"synthetic-private-binding"},user:{id:id(1)}})}}) as unknown as SeatsAuth});
  const identity=await resolver.resolve(new Headers());assert.ok(identity);
  const actualPurpose:PublicationSqlDependencies["currentPurpose"]=async(tx,k,actorId,purpose,mode)=>{
    const current=await resolver.current(tx,identity);if(!current)return null;
    const authorized=await authorizeCurrentPurpose(tx,current,{tenantId:k.tenantId,occurrenceId:k.occurrenceId,purpose:"publish-plan"});
    return authorized.ok&&authorized.actor.actorId===actorId?{...k,actorId,purpose,mode,authorityRevision:authorized.grant.authorityRevision}:null;
  };
  const input=baseInput([],[],matrixFrom([]),{inputVersion:"9",occurrenceDate:"2026-10-18",now:()=>0});
  const deps:PublicationSqlDependencies={pool,candidateFingerprint:"synthetic-canonical-protocol",
    assignmentTiming:async()=>{throw Error("timing must not be called during preparation");},
    currentPurpose:actualPurpose,lockPreparationAuthority:async(tx,k,actor,m)=>{const g=await actualPurpose(tx,k,actor,"prepare",m);return g&&state.wrongPurpose?{...g,purpose:"publish"}:g;},
    controls:async()=>({policyRevision:"v2",configRevision:"c1",mode:"weekly_automatic",publishBefore:"2026-10-18T12:30:00Z",planningAllowed:true}),
    readers:{demand:{async confirmedLegsForMatching(scope){return {ok:true,snapshot:{scope,confirmedLegs:[]}};}},supply:{async yesOffersForMatching(){state.strictReads++;throw Error("RR reader forbidden for real preparation");}}},
    preparationSupply:{async yesOffersForHeldPreparation(scope,tx,access){await access.assertCurrent(tx,scope);state.heldReads++;if(state.changeDuringRead)state.input++;await access.assertCurrent(tx,scope);return {ok:true,snapshot:{scope,yesOffers:[]}};}},
    context:async(_tx,scope)=>{const {legs:_l,offers:_o,inputVersion:_v,...values}=input;return {scope,values};},recipientEffects:async()=>null,supersedeAssignmentNotices:async()=>{},
  };
  const repo=createSqlPublicationRepository(deps);
  return {state,repo,deps,identity,resolver,key,rowsFor,prepare:()=>prepareSundayPlan(repo,key,id(5),id(6))};
}
test("actual canonical fence accepts guarded RC preparation, no strict RR source fallback",async()=>{
  const f=await fixture();assert.ok(await f.prepare());assert.equal(f.state.proposals,1);assert.equal(f.state.strictReads,0);assert.equal(f.state.heldReads,1);
  assert.equal(f.state.queries.includes("BEGIN ISOLATION LEVEL REPEATABLE READ"),false);
  const authority=f.state.queries.findIndex(q=>q.includes("seats_lock_entry_challenges")),occurrence=f.state.queries.findIndex(q=>q.includes("FOR UPDATE"));
  assert.ok(authority>=0&&occurrence>authority);
});
test("actual canonical current still rejects RR and token rotation/phone loss under unchanged IDs",async()=>{
  const f=await fixture();const tx:PublicationTx={async query<T extends Record<string,unknown>>(sql:string,p?:readonly unknown[]){return f.rowsFor(sql,p) as unknown as T[];}};
  f.state.isolation="repeatable read";await assert.rejects(f.resolver.current(tx,f.identity),SessionUnavailable);
  for(const kind of ["token","phone"] as const){const g=await fixture();if(kind==="token")g.state.token="rotated";else g.state.verified=false;
    await assert.rejects(g.prepare);assert.equal(g.state.proposals,0);assert.equal(g.state.heldReads,0);
  }
});
test("wrong preparation purpose or current facts changed mid-read cannot store proposal",async()=>{
  for(const kind of ["purpose","source"] as const){const f=await fixture();if(kind==="purpose")f.state.wrongPurpose=true;else f.state.changeDuringRead=true;
    await assert.rejects(f.prepare);assert.equal(f.state.proposals,0);assert.equal(f.state.strictReads,0);
  }
});
test("preparation access rejects foreign Tx and expires at source-return boundary",async()=>{
  const f=await fixture();let saved:HeldPublicationSupplyAccess<PublicationTx>|undefined;let originalTx:PublicationTx|undefined;
  f.deps.preparationSupply={async yesOffersForHeldPreparation(scope,tx,access){saved=access;originalTx=tx;
    await assert.rejects(access.assertCurrent({query:tx.query},scope));await access.assertCurrent(tx,scope);
    return {ok:true,snapshot:{scope,yesOffers:[]}};
  }};
  assert.ok(await f.prepare());assert.ok(saved&&originalTx);
  await assert.rejects(saved.assertCurrent(originalTx,{...f.key,inputVersion:"9"}));
});
