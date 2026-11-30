/** Scripted SQL/connection protocol tests, NOT real PostgreSQL/RLS/concurrency. */
import assert from "node:assert/strict";
import test from "node:test";
import { allowsLocalSyntheticSource, attestLocalSyntheticRuntime } from "../../../db/src/local-synthetic-runtime.ts";
import { createSqlPublicationRepository, type PublicationClient, type PublicationSqlDependencies, type PublicationTx } from "../src/publication-sql.ts";
import { prepareSundayPlan, publishSundayPlan, PublicationUnavailable, type PublicationCommand, type PublicationMode } from "../src/sunday-publication.ts";
import { readCurrentPublication, validateCurrentRemainingRoute } from "../src/current-publication.ts";
import { publicationRoutes,type DispatchRequest,type DispatchReply } from "../src/publication-routes.ts";
import { assignmentTimingDigest, type NormalizedAssignmentTiming } from "../src/assignment-timing.ts";
import { baseInput,driver,leg,matrixFrom,offer,person,place,vehicle } from "../../../../evals/matching/fixture.ts";

const id=(n:number)=>`10000000-0000-4000-8000-${String(n).padStart(12,"0")}`;
const WARD=id(1),OCC=id(2),ACTOR=id(3),DRIVER=id(4),CAR=id(5),REQ=id(6),RIDER=id(7),OFFER=id(8),PROPOSAL=id(9);
const CONFIG="e".repeat(64);
function harness(event=false) {
  const mode:PublicationMode=event?"leader_event":"weekly_automatic";
  const key={tenantId:WARD,occurrenceId:OCC};
  const day=event?"2026-10-15":"2026-10-11";
  const input=baseInput([leg(`${REQ}:outbound`,[person(RIDER,"male",30)],place("home"),{requestId:REQ}),leg(`${REQ}:return`,[person(RIDER,"male",30)],place("home"),{requestId:REQ})],
    [offer(`${OFFER}:outbound`,driver(DRIVER,"male"),vehicle(CAR,5),place("origin"),{departureBucket:`${day}T16`}),
     offer(`${OFFER}:return`,driver(DRIVER,"male"),vehicle(CAR,5),place("origin"),{direction:"return",departureBucket:`${day}T18`})],
    matrixFrom([["origin","home",4],["home","riverside-chapel",5],["origin","riverside-chapel",7],
      ["riverside-chapel","home",5],["home","origin",4],["riverside-chapel","origin",7]],[`${day}T16`,`${day}T18`]),
    {inputVersion:"1",occurrenceDate:day,now:()=>0});
  let state={input:1,progress:0,tenant:19,plan:0,proposals:new Map<string,Record<string,unknown>>(),plans:[] as unknown[],
    legStates:new Map([["outbound","confirmed"],["return","confirmed"]]),
    grants:[] as unknown[],outbox:[] as unknown[],notices:[] as unknown[],timings:[] as unknown[],occupants:[] as unknown[],receipts:new Map<string,{payload_digest:string;result:{planId:string}}>()};
  const queries:{sql:string;params:unknown[]}[]=[];
  const priorAssignments:Record<string,unknown>[]=[];
  const priorPeople:Record<string,unknown>[]=[];
  let fault:"none"|"outbox"|"notice"|"timing"|"resource"|"stale"|"missing_assigned"|"missing_unmet"="none";
  let clocks=[`${day}T12:00:00Z`]; let permitted=true; let released=0;
  const client:PublicationClient={
    async query(sql,params=[]){
      queries.push({sql,params}); let rows:Record<string,unknown>[]=[];
      if(sql.startsWith("BEGIN")){before=structuredClone(state);}
      else if(sql==="ROLLBACK"){state=before!;}
      else if(sql==="COMMIT"){}
      else if(sql.includes("seats_set_context")){}
      else if(sql.includes("AS tenant_id")&&sql.includes("AS actor_id")) rows=[{tenant_id:WARD,actor_id:ACTOR}];
      else if(sql.startsWith("SELECT clock_timestamp"))rows=[{now:clocks.length>1?clocks.shift():clocks[0]}];
      else if(sql==="SHOW transaction_isolation")rows=[{transaction_isolation:"read committed"}];
      else if(sql.includes("SELECT o.input_version"))rows=[{input_version:state.input,progress_version:state.progress,revision:1,publication_revision:state.plan,tenant_version:state.tenant,status:"scheduled",kind:event?"one_off":"sunday",occurrence_date:day}];
      else if(sql.includes("SELECT occurrence_id"))rows=[{occurrence_id:params[1]}];
      else if(sql.startsWith("SELECT a.assignment_id::text,a.route_id"))rows=priorAssignments;
      else if(sql.startsWith("SELECT ap.person_id::text,r.driver_person_id"))rows=priorPeople;
      else if(sql.includes("SELECT payload_digest,result FROM command_receipt")){const r=state.receipts.get(`${params[0]}/${params[1]}/${params[2]}`);rows=r?[r]:[];}
      else if(sql.startsWith("INSERT INTO dispatch_proposal"))state.proposals.set(String(params[2]),{proposal_id:params[2],tenant_version:params[3],input_version:params[4],progress_version:params[5],occurrence_revision:params[6],previous_plan_revision:params[7],policy_revision:params[8],config_revision:params[9],seed:params[10],result:JSON.parse(String(params[12])),publication_mode:params[13]});
      else if(sql.includes("FROM dispatch_proposal WHERE")){const r=state.proposals.get(String(params[2]));rows=r?[r]:[];}
      else if(sql.startsWith("SELECT 1 FROM dispatch_proposal p")) rows=clocks[0]! >= `${day}T12:30:00Z` ? [{}] : [];
      else if(sql.includes("AS matcher_offer_id"))rows=input.offers.map(o=>({matcher_offer_id:o.offerId,offer_id:OFFER,leg:o.direction,driver_id:DRIVER,vehicle_id:CAR,
        driver_commitment_id:id(o.direction==="outbound"?10:12),vehicle_commitment_id:id(o.direction==="outbound"?11:13),
        from_time:`${day}T${o.direction==="outbound"?"14":"16"}:00:00Z`,to_time:`${day}T${o.direction==="outbound"?"15":"17"}:00:00Z`}));
      else if(sql.startsWith("UPDATE occurrence SET publication_revision")){
        if(fault!=="stale"&&params[2]===state.input&&params[3]===state.progress&&params[5]===state.plan){state.plan++;rows=[{publication_revision:state.plan}];}
      }
      else if(sql.startsWith("UPDATE tenant_stream")){if(params[1]===state.tenant){state.tenant++;rows=[{version:state.tenant}];}}
      else if(sql.startsWith("INSERT INTO dispatch_plan"))state.plans.push(params);
      else if(sql.startsWith("UPDATE resource_commitment")){if(fault==="resource")throw {code:"23P01",constraint:"resource_commitment_no_overlap",detail:"private other ward"};rows=[{commitment_id:params[1]}];}
      else if(sql.startsWith("INSERT INTO dispatch_assignment_leg"))rows=[{assignment_id:params[1]}];
      else if(sql.startsWith("INSERT INTO dispatch_assignment_person"))rows=[{person_id:params[5]}];
      else if(sql.startsWith("UPDATE request_leg SET state=")){
        const next = sql.startsWith("UPDATE request_leg SET state='assigned'") ? "assigned" : "unmet";
        const direction = next === "assigned" ? String(params[2]) : String(params[2]).split(":")[1]!;
        if (fault !== `missing_${next}` && state.legStates.has(direction)) {
          state.legStates.set(direction,next);
          if (sql.includes("RETURNING leg")) rows=[{leg:direction}];
        }
      }
      else if(sql.startsWith("INSERT INTO dispatch_segment_occupant"))state.occupants.push(params);
      else if(sql.startsWith("INSERT INTO dispatch_contact_grant"))state.grants.push(params);
      else if(sql.includes("dispatch:persist-normalized-assignment-timing")){if(fault==="timing")throw new Error("scripted timing failure");state.timings.push(params);rows=[{assignment_id:params[2]}];}
      else if(sql.startsWith("INSERT INTO domain_outbox")){if(fault==="outbox")throw new Error("scripted outbox failure");state.outbox.push(JSON.parse(String(params[3])));}
      else if(sql.startsWith("INSERT INTO dispatch_publication_notice")){if(fault==="notice")throw new Error("scripted notice failure");state.notices.push(params);}
      else if(sql.startsWith("INSERT INTO command_receipt"))state.receipts.set(`${params[0]}/${params[1]}/${params[2]}`,{payload_digest:String(params[3]),result:JSON.parse(String(params[4]))});
      else if(sql.startsWith("SELECT pg_advisory")||sql.startsWith("SELECT request_id")||sql.startsWith("SELECT offer_id")||sql.startsWith("UPDATE dispatch_")||sql.startsWith("UPDATE request_leg")||sql.startsWith("INSERT INTO dispatch_")){}
      else throw new Error(`unhandled SQL: ${sql}`);
      return {rows};
    },release(){released++;},
  };
  let before:typeof state|null=null;
  const seenTx:PublicationTx[]=[];
  const deps:PublicationSqlDependencies={pool:{async connect(){return client;}},candidateFingerprint:"synthetic-source-fingerprint",
    async assignmentTiming(tx,plan,planId,assignments){
      // Explicit synthetic normalizer contract for this scripted SQL harness;
      // no live policy/DB authority is inferred from these test values.
      seenTx.push(tx);
      return assignments.map(a=>{
        const d=plan.routeDetails.find(d=>d.legs.some(l=>l.requestId===a.requestId&&l.direction===a.direction))!;
        const route=plan.routes.find(r=>r.offerId===d.offerId&&r.driverId===a.driverId)!;
        const position=d.legs.findIndex(l=>l.requestId===a.requestId&&l.direction===a.direction);
        const departure=Date.parse(`${day}T${a.direction==="outbound"?"14":"16"}:00:00Z`);
        const pickup=a.direction==="outbound"?d.stops[position]!.offsetMinutes:0;
        const dropoff=a.direction==="outbound"?route.totalMinutes!:d.stops[position]!.offsetMinutes;
        const v:NormalizedAssignmentTiming={assignmentId:a.assignmentId,stopPosition:position,departureAt:new Date(departure).toISOString(),
          pickupOffsetMinutes:pickup,dropoffOffsetMinutes:dropoff,readyFromAt:new Date(departure+pickup*60000).toISOString(),
          readyUntilAt:new Date(departure+pickup*60000).toISOString(),promisedLegEndAt:new Date(departure+dropoff*60000).toISOString(),
          timeZone:"America/New_York",factId:id(70),sourceRevision:1,matrixRevision:"synthetic-explicit-1",matrixDigest:"a".repeat(64),
          effectiveConfigRevision:CONFIG,policyRevision:"synthetic-explicit-policy-1",policySourceRef:"scripted fixture source only",qualification:"synthetic-fixture",projectionRevision:""};
        v.projectionRevision=assignmentTimingDigest({tenantId:plan.tenantId,occurrenceId:plan.occurrenceId,planId,personIds:a.personIds,driverId:a.driverId},v);return v;
      });
    },
    async lockPreparationAuthority(_tx,k,actorId,m){return {...k,actorId,purpose:"prepare",mode:m,authorityRevision:"current-role-1"};},
    preparationSupply:{async yesOffersForHeldPreparation(scope,tx,access){await access.assertCurrent(tx,scope);seenTx.push(tx);return {ok:true,snapshot:{scope,yesOffers:input.offers}};}},
    async lockPublicationAuthority(_tx,k,actorId,m){return {...k,actorId,purpose:"publish",mode:m,authorityRevision:"current-role-1"};},
    heldSupply:{async yesOffersForHeldPublication(scope,tx,access){await access.assertCurrent(tx,scope);seenTx.push(tx);return {ok:true,snapshot:{scope,yesOffers:input.offers}};}},
    async supersedeAssignmentNotices(){},
    async currentPurpose(tx,k,actorId,purpose,m){seenTx.push(tx);await tx.query("SELECT seats_set_context($1,$2)",[k.tenantId,actorId]);return permitted?{...k,actorId,purpose,mode:m,authorityRevision:"current-role-1"}:null;},
    async controls(){return {policyRevision:"v2",configRevision:CONFIG,mode,publishBefore:`${day}T12:30:00Z`,planningAllowed:true};},
    readers:{demand:{async confirmedLegsForMatching(scope,tx){seenTx.push(tx);return {ok:true,snapshot:{scope,confirmedLegs:input.legs}};}},
      supply:{async yesOffersForMatching(scope,tx){seenTx.push(tx);return {ok:true,snapshot:{scope,yesOffers:input.offers}};}}},
    async context(tx,scope){seenTx.push(tx);const {legs:_l,offers:_o,inputVersion:_v,...values}=input;return {scope,values};},
    async recipientEffects(_tx,plan,_planId,revision,assignments){return {grants:assignments.flatMap(a=>a.personIds.map(p=>({assignmentId:a.assignmentId,subjectPersonId:p,driverPersonId:a.driverId,contactRevision:"contact1",authorityRevision:"grant1",expiresAt:`${day}T22:00:00Z`}))),
      notices:[{...key,recipientAudience:"requester",aboutPersonIds:[RIDER],displayedSubjectIds:[RIDER],assignmentIds:assignments.map(a=>a.assignmentId),occurrenceRevision:plan.revisions.occurrence,planRevision:revision,recipientPersonId:RIDER,recipientKind:"member",contactRevision:"contact1",template:"assignment",templateVersion:"1",params:{firstName:"Synthetic"},logicalKey:`${OCC}/${revision}/${RIDER}/assignment/1`,purpose:"assignment",expiresAt:null,locale:"en",consentRevision:"consent1",recipientAuthorityRevision:"recipient1"}]};},
  };
  const repo=createSqlPublicationRepository(deps);
  const command:PublicationCommand={...key,actorId:ACTOR,commandId:id(20),proposalId:PROPOSAL,expected:{tenant:"19",input:"1",progress:"0",occurrence:"1",plan:"0",policy:"v2",config:CONFIG},mode};
  return {repo,deps,input,key,command,queries,seenTx,priorAssignments,priorPeople,get state(){return state;},get released(){return released;},set fault(v:typeof fault){fault=v;},set clocks(v:string[]){clocks=v;},set permitted(v:boolean){permitted=v;},
    async prepare(){return prepareSundayPlan(repo,key,ACTOR,PROPOSAL,mode);}};
}

for (const expiry of ["in window", "before insert", "after insert"] as const) {
  test(`proposal persistence checks the issued source on its own transaction: ${expiry}`, async () => {
    const h = harness();
    const target = { database: "seats_dl2_scratch_source", databaseOid: "16390", systemIdentifier: "123456789", login: "seats_app" as const };
    const scope = { tenantId: WARD, fixtureRef: "dl2-test", authorityRef: "dl2-test-source", sourceRevision: 1 };
    const row = { database: target.database, oid: target.databaseOid, login: target.login, effective: target.login,
      address: "127.0.0.1", port: 5432, superuser: false, bypass: false, now_ms: "1000" };
    const seal = await attestLocalSyntheticRuntime({ environment: "test", target, scope,
      databaseURL: `postgres://seats_app@127.0.0.1:20228/${target.database}`,
      validFrom: new Date(500).toISOString(), validUntil: new Date(2000).toISOString(),
      applicationProbe: { query: async () => ({ rows: [row] }) },
      ownerProbe: { query: async () => ({ rows: [{ ...row, login: "seats_t6_owner", effective: "seats_t6_owner",
        superuser: true, system_identifier: target.systemIdentifier }] }) },
    });
    const connect = h.deps.pool.connect.bind(h.deps.pool);
    h.deps.pool.connect = async () => {
      const client = await connect();
      const query = client.query.bind(client);
      return { release: client.release.bind(client), async query(sql, params) {
        if (!sql.startsWith("SELECT current_database()")) return query(sql, params);
        const expired = h.released > 0 && (expiry === "before insert" || (expiry === "after insert" && h.state.proposals.size > 0));
        return { rows: [{ ...row, now_ms: expired ? "2000" : "1999" }] };
      } };
    };
    const controls = h.deps.controls.bind(h.deps);
    h.deps.controls = async (tx, key) =>
      await allowsLocalSyntheticSource(seal, { query: async sql => ({ rows: await tx.query(sql) }) }, scope)
        ? controls(tx, key) : null;
    const repo = createSqlPublicationRepository({ ...h.deps, recheckProposalSource: true });
    const prepare = () => prepareSundayPlan(repo, h.key, ACTOR, PROPOSAL);
    if (expiry === "in window") {
      assert.ok(await prepare());
      assert.equal(h.state.proposals.size, 1);
    } else {
      await assert.rejects(prepare(), PublicationUnavailable);
      assert.equal(h.state.proposals.size, 0);
      assert.equal(h.queries.some(q => q.sql.startsWith("INSERT INTO dispatch_proposal")), expiry === "after insert");
      assert.equal(h.queries.at(-1)?.sql, "ROLLBACK");
    }
  });
}

test("existing callers save a proposal without additional source reads on the insertion transaction", async () => {
  const h = harness();
  const controls = h.deps.controls.bind(h.deps);
  h.deps.controls = async (tx, key) => {
    assert.equal(h.released, 0, "existing controls run during the input transaction");
    return controls(tx, key);
  };
  assert.ok(await h.prepare());
  assert.equal(h.released, 2);
  assert.equal(h.state.proposals.size, 1);
});

test("concrete SQL persists plan, existing commitments, booked snapshots, every segment, grants, notice and receipt",async()=>{
  // what_bug_this_catches: a publication callback that never writes real SQL or creates overlapping duplicate reservations.
  const h=harness();assert.ok(await h.prepare());assert.equal((await publishSundayPlan(h.repo,h.command)).family,"committed");
  assert.equal(h.state.plans.length,1);assert.equal(h.state.grants.length,2);assert.equal(h.state.outbox.length,1);assert.equal(h.state.receipts.size,1);assert.ok(h.state.occupants.length>0);
  assert.equal(h.queries.filter(q=>q.sql.startsWith("UPDATE resource_commitment")).length,4);
  assert.equal(h.queries.some(q=>q.sql.startsWith("INSERT INTO resource_commitment")),false);
  assert.equal(h.queries.filter(q=>q.sql.startsWith("INSERT INTO dispatch_notice_assignment")).length,2);
  assert.deepEqual((h.state.outbox[0] as {permittedPersonIds:string[]}).permittedPersonIds,[RIDER]);
  assert.ok(h.queries.some(q=>q.sql.includes("'messaging.dispatch'")));
  assert.ok(h.queries.some(q=>q.sql.includes("q.pickup_snapshot_id")&&q.sql.includes("q.version")));
  assert.ok(h.queries.some(q=>q.sql.startsWith("INSERT INTO dispatch_request_revision")));
  assert.equal(h.queries.some(q=>q.sql==="BEGIN ISOLATION LEVEL REPEATABLE READ"),false,"real preparation uses guarded READ COMMITTED");
  assert.ok(h.queries.some(q=>q.sql==="BEGIN ISOLATION LEVEL READ COMMITTED"));
  const lastCommit=h.queries.map(q=>q.sql).lastIndexOf("COMMIT");assert.match(h.queries[lastCommit-1]!.sql,/clock_timestamp/);
  assert.equal(h.released,3); // Snapshot, immutable proposal save, publication.
});

test("SQL receipt exact retry is one write; changed occurrence conflicts under same command key",async()=>{
  // what_bug_this_catches: repeating publication or replaying another Sunday's plan.
  const h=harness();await h.prepare();const first=await publishSundayPlan(h.repo,h.command);
  assert.equal(first.family,"committed");assert.equal((await publishSundayPlan(h.repo,h.command)).family,"already_applied");
  assert.deepEqual(await publishSundayPlan(h.repo,{...h.command,occurrenceId:id(21)}),{family:"idempotency_conflict"});
  assert.equal(h.state.plans.length,1);assert.equal(h.state.outbox.length,1);
});

for(const fault of ["outbox","notice","timing","resource","stale"] as const)test(`SQL ${fault} failure rolls back all stored effects`,async()=>{
  // what_bug_this_catches: partial plan/grants/messages/receipt or leaking a foreign resource reservation.
  const h=harness();await h.prepare();h.fault=fault;
  if(fault==="outbox"||fault==="notice"||fault==="timing")await assert.rejects(publishSundayPlan(h.repo,h.command),/scripted (outbox|notice|timing)/);
  else assert.deepEqual(await publishSundayPlan(h.repo,h.command),{family:fault==="resource"?"pairing_unavailable":"version_conflict"});
  assert.equal(h.state.plans.length,0);assert.equal(h.state.grants.length,0);assert.equal(h.state.outbox.length,0);assert.equal(h.state.notices.length,0);assert.equal(h.state.timings.length,0);assert.equal(h.state.receipts.size,0);assert.equal(h.state.plan,0);assert.equal(h.state.tenant,19);
  assert.ok(h.queries.some(q=>q.sql==="ROLLBACK"));
});

test("database clock crossing after writes rolls back SQL plan, grants, outbox and receipt",async()=>{
  // what_bug_this_catches: returning a late refusal commits effects already written.
  const h=harness();await h.prepare();h.clocks=["2026-10-11T12:29:59Z","2026-10-11T12:30:00Z"];
  assert.deepEqual(await publishSundayPlan(h.repo,h.command),{family:"cutoff_closed"});
  assert.equal(h.state.plans.length,0);assert.equal(h.state.receipts.size,0);assert.equal(h.state.outbox.length,0);assert.equal(h.state.grants.length,0);
});

test("stale input/current authority refuses before persistence",async()=>{
  const h=harness();await h.prepare();h.state.input++;
  assert.deepEqual(await publishSundayPlan(h.repo,h.command),{family:"version_conflict"});
  h.permitted=false;assert.deepEqual(await publishSundayPlan(h.repo,h.command),{family:"forbidden"});assert.equal(h.state.plans.length,0);
});

test("next-day explicit leader event publishes without Saturday jobs; mode is not an automatic cutoff bypass",async()=>{
  // what_bug_this_catches: next-day readiness waits for Saturday scheduler or silently applies Sunday deadlines.
  const h=harness(true);assert.ok(await h.prepare());assert.equal((await publishSundayPlan(h.repo,h.command)).family,"committed");
  assert.equal(h.input.occurrenceDate,"2026-10-15");assert.equal(h.queries.some(q=>/scheduled_action|Friday|Saturday/.test(q.sql)),false);
  assert.deepEqual(await publishSundayPlan(h.repo,{...h.command,mode:"weekly_automatic"}),{family:"idempotency_conflict"});
});

test("an admitted current event proposal reports cutoff before expired matching inputs; durable replay wins", async () => {
  const closed = harness(true);
  assert.ok(await closed.prepare());
  closed.clocks = ["2026-10-15T12:30:00Z"];
  closed.queries.length = 0;
  assert.deepEqual(await publishSundayPlan(closed.repo, closed.command), {family:"cutoff_closed"});
  assert.equal(closed.state.plans.length, 0);
  assert.equal(closed.state.outbox.length, 0);
  assert.equal(closed.state.receipts.size, 0);
  assert.equal(closed.queries.some(q => q.sql.includes("SELECT o.input_version")), false);
  closed.permitted = false;
  assert.deepEqual(await publishSundayPlan(closed.repo, closed.command), {family:"forbidden"});

  const open = harness(true);
  assert.ok(await open.prepare());
  const first = await publishSundayPlan(open.repo, open.command);
  assert.equal(first.family, "committed");
  open.clocks = ["2026-10-15T12:30:01Z"];
  open.queries.length = 0;
  assert.deepEqual(await publishSundayPlan(open.repo, open.command), {...first, family:"already_applied"});
  assert.equal(open.queries.some(q => q.sql.startsWith("SELECT 1 FROM dispatch_proposal p")), false);
  assert.equal(open.state.plans.length, 1);
});

test("unmet return is persisted honestly with outbound-only commitments",async()=>{
  const h=harness();h.input.offers=[h.input.offers[0]!];const p=await h.prepare();assert.ok(p);
  assert.equal(p.result.requests[0]!.status,"partial");assert.equal((await publishSundayPlan(h.repo,h.command)).family,"committed");
  assert.ok(h.queries.some(q=>q.sql.startsWith("UPDATE request_leg SET state='unmet'")&&q.params[2]===`${REQ}:return`));
  assert.equal(h.queries.filter(q=>q.sql.startsWith("UPDATE resource_commitment")).length,2);
  assert.deepEqual(Object.fromEntries(h.state.legStates), {outbound:"assigned",return:"unmet"});
});

for (const fault of ["missing_assigned","missing_unmet"] as const) {
  test(`publication rolls back if the rider's ${fault} leg update affects no row`,async()=>{
    const h=harness();
    h.input.offers=[h.input.offers[0]!];
    assert.ok(await h.prepare());
    h.fault=fault;
    assert.deepEqual(await publishSundayPlan(h.repo,h.command),{family:"version_conflict"});
    assert.deepEqual(Object.fromEntries(h.state.legStates),{outbound:"confirmed",return:"confirmed"});
    assert.equal(h.state.plans.length,0);
    assert.equal(h.state.outbox.length,0);
    assert.equal(h.state.receipts.size,0);
    assert.equal(h.queries.at(-1)?.sql,"ROLLBACK");
  });
}

test("unknown current recipient effects abort rather than publish without required grants/intents",async()=>{
  const h=harness();await h.prepare();h.deps.recipientEffects=async()=>null;
  assert.deepEqual(await publishSundayPlan(h.repo,h.command),{family:"temporarily_unavailable"});assert.equal(h.state.plans.length,0);assert.equal(h.state.receipts.size,0);
});

test("wrong occurrence date from context cannot change policy ages under an unchanged stamp",async()=>{
  // what_bug_this_catches: a caller/context adapter supplies another day while SQL occurrence scope/version appears current.
  const h=harness(true);h.input.occurrenceDate="2026-10-11";
  assert.equal(await h.prepare(),null);assert.equal(h.state.proposals.size,0);
});

test("stored view distinguishes no-plan from a deliberately published empty plan",async()=>{
  // what_bug_this_catches: input version labelled planRevision or absent publication called an empty success.
  let published=false;const tx:PublicationTx={async query<T extends Record<string,unknown>>(sql:string){
    const rows=sql.includes("AS tenant_id")?[{tenant_id:WARD,actor_id:ACTOR}]:sql.includes("SELECT o.publication_revision")?[{publication_revision:published?2:0,input_version:17,plan_id:published?id(22):null,result:published?{unmet:[]}:null}]:sql.startsWith("SELECT publication_revision")?[{publication_revision:published?2:0,input_version:17}]:[];
    return rows as unknown as T[];
  }};
  const audience=async()=>({...{tenantId:WARD,occurrenceId:OCC},actorId:ACTOR,audience:"leader" as const,personIds:[],authorityRevision:"role1"});
  assert.deepEqual(await readCurrentPublication(tx,{tenantId:WARD,occurrenceId:OCC},audience),{kind:"no_plan",planRevision:"0",inputVersion:"17"});
  published=true;const r=await readCurrentPublication(tx,{tenantId:WARD,occurrenceId:OCC},audience);assert.equal(r?.kind,"published");assert.equal(r?.planRevision,"2");
});

test("current remaining-route policy rechecks removed supporters; unknown/stale progress is held",()=>{
  // what_bug_this_catches: reusing a stored allow flag after an accompanying person leaves.
  const h=harness();h.input.legs=[leg(`${REQ}:outbound`,[person(RIDER,"female",30),person(id(25),"female",30)],place("home"))];
  const c={inputVersion:"1",progressVersion:"0",expectedProgressVersion:"0",offerId:`${OFFER}:outbound`,legIds:[`${REQ}:outbound`],departedStops:1,removedPersonIds:[] as string[]};
  assert.equal(validateCurrentRemainingRoute(h.input,c).ok,true);
  assert.equal(validateCurrentRemainingRoute(h.input,{...c,removedPersonIds:[id(25)]}).ok,false);
  assert.equal(validateCurrentRemainingRoute(h.input,{...c,departedStops:null}).ok,false);
  assert.equal(validateCurrentRemainingRoute(h.input,{...c,progressVersion:"1"}).ok,false);
});

test("publication route derives server actor, rejects actor injection and returns only bounded proposal metadata",async()=>{
  // what_bug_this_catches: browser actor/authority/body roster used as a matching-purpose principal.
  const h=harness();const handlers=new Map<string,(req:DispatchRequest,reply:DispatchReply)=>Promise<unknown>>();let denied=false;
  publicationRoutes({post(p,fn){handlers.set(p,fn);}}, {repo:h.repo,async resolvePrincipal(){return denied?null:{actorId:ACTOR,tenantId:WARD};}});
  let status=0;let body:unknown;const headers:Record<string,string>={};
  const reply:DispatchReply={code(n){status=n;return this;},header(k,v){headers[k]=v;return this;},send(v){body=v;return v;}};
  const prepare=handlers.get("/v1/dispatch/occurrences/:occurrenceId/prepare")!;
  const request:DispatchRequest={params:{occurrenceId:OCC},body:{tenantContext:WARD,mode:"weekly_automatic"},headers:{}};
  await prepare({...request,body:{...(request.body as object),actorId:id(99)}},reply);assert.equal(status,400);assert.equal(h.state.proposals.size,0);
  denied=true;await prepare(request,reply);assert.equal(status,403);assert.equal(h.state.proposals.size,0);
  denied=false;await prepare(request,reply);assert.equal(status,200);assert.equal(headers["Cache-Control"],"no-store");assert.equal(h.state.proposals.size,1);
  assert.doesNotMatch(JSON.stringify(body),/birthDate|driverId|rider|phone|home|origin/);
});

test("same-command PK retry is bounded and rolls back/release each losing transaction",async()=>{
  // what_bug_this_catches: aborting a cross-occurrence receipt race without replay, or retrying forever.
  const h=harness();let attempts=0,rollbacks=0,releases=0;
  h.deps.pool={async connect(){return {async query(sql:string){if(sql.startsWith("INSERT INTO command_receipt")){attempts++;throw {code:"23505",constraint:"command_receipt_pkey"};}if(sql==="ROLLBACK")rollbacks++;return {rows:[]};},release(){releases++;}};}};
  const repo=createSqlPublicationRepository(h.deps);
  await assert.rejects(repo.transaction(async tx=>{await tx.query("INSERT INTO command_receipt ...");return 0;}));
  assert.equal(attempts,2);assert.equal(rollbacks,2);assert.equal(releases,2);
});

test("no-plan audience revoked after query discloses no status",async()=>{
  let calls=0;const tx:PublicationTx={async query<T extends Record<string,unknown>>(sql:string){return (sql.includes("AS tenant_id")?[{tenant_id:WARD,actor_id:ACTOR}]:[{publication_revision:0,input_version:1}]) as unknown as T[];}};
  const result=await readCurrentPublication(tx,{tenantId:WARD,occurrenceId:OCC},async()=>++calls===1?{tenantId:WARD,occurrenceId:OCC,actorId:ACTOR,audience:"leader",personIds:[],authorityRevision:"a1"}:null);
  assert.equal(result,null);
});

test("stored ACK tuple exposes exact plan revision distinct from current input version",async()=>{
  // what_bug_this_catches: D34 displays the input counter as a plan/ACK revision or infers ACK from publication.
  const tx:PublicationTx={async query<T extends Record<string,unknown>>(sql:string){
    const rows=sql.includes("AS tenant_id")?[{tenant_id:WARD,actor_id:ACTOR}]:sql.includes("SELECT o.publication_revision")?
      [{publication_revision:2,input_version:19,plan_id:id(22),result:{unmet:[]}}]:sql.startsWith("SELECT publication_revision")?
      [{publication_revision:2,input_version:19}]:[{request_id:REQ,direction:"return",driver_person_id:DRIVER,route_id:id(23),assignment_id:id(24),ack_status:"not_acknowledged"}];
    return rows as unknown as T[];
  }};
  const r=await readCurrentPublication(tx,{tenantId:WARD,occurrenceId:OCC},async()=>({tenantId:WARD,occurrenceId:OCC,actorId:ACTOR,audience:"leader",personIds:[],authorityRevision:"a1"}));
  assert.ok(r?.kind==="published");assert.equal(r.inputVersion,"19");assert.deepEqual(r.legs[0],{requestId:REQ,direction:"return",driverPersonId:DRIVER,routeId:id(23),assignmentId:id(24),planRevision:"2",ackStatus:"not_acknowledged"});
});

test("foreign recipient-subject or wrong route driver refuses and rolls back source notices",async()=>{
  for(const kind of ["foreign-subject","wrong-driver"] as const){
    const h=harness();await h.prepare();const original=h.deps.recipientEffects;
    h.deps.recipientEffects=async(...args)=>{const effects=await original(...args);assert.ok(effects);return {...effects,notices:effects.notices.map(n=>kind==="foreign-subject"?{...n,aboutPersonIds:[id(88)]}:{...n,recipientAudience:"driver",recipientPersonId:id(88)})};};
    assert.equal((await publishSundayPlan(h.repo,h.command)).family,"temporarily_unavailable");
    assert.equal(h.state.outbox.length,0);assert.equal(h.state.receipts.size,0);assert.equal(h.state.plans.length,0);
  }
});

test("cancellation preserves exact older assignment subject lineage without restoring its grants",async()=>{
  const h=harness();await h.prepare();const oldPerson=id(86),oldAssignment=id(87),oldPlan=id(88),oldRoute=id(89);
  h.priorAssignments.push({assignment_id:oldAssignment,route_id:oldRoute,plan_id:oldPlan,plan_revision:1});
  h.priorPeople.push({person_id:oldPerson,driver_person_id:DRIVER});
  const original=h.deps.recipientEffects;
  h.deps.recipientEffects=async(...args)=>{const effects=await original(...args);assert.ok(effects);return {grants:[],notices:effects.notices.map(n=>({...n,purpose:"cancellation",template:"cancellation",params:{},aboutPersonIds:[oldPerson],displayedSubjectIds:[oldPerson],assignmentIds:[oldAssignment]}))};};
  assert.equal((await publishSundayPlan(h.repo,h.command)).family,"committed");
  const relation=h.queries.find(q=>q.sql.startsWith("INSERT INTO dispatch_notice_assignment"));assert.ok(relation);
  assert.deepEqual(relation.params.slice(2),[oldAssignment,oldRoute,oldPlan,1]);
  assert.equal(h.state.grants.length,0);
  const payload=h.state.outbox[0] as {purpose:string;aboutPersonIds:string[]};
  assert.equal(payload.purpose,"cancellation");assert.deepEqual(payload.aboutPersonIds,[oldPerson]);
  const stored = h.queries.find(q=>q.sql.startsWith("INSERT INTO dispatch_publication_notice"))!;
  assert.equal(stored.params[13],"{}");
  assert.equal(stored.params[16],1);assert.equal(stored.params[17],null);
});

for (const changeClass of [undefined, "changed_pickup", "other_plan_change"] as const) test(`notice stores independent occurrence revision and ${changeClass ?? "first assignment"} witness`, async () => {
  // what_bug_this_catches: the outbox has a class/revision but the relational notice drops them, so changed notices can never be independently qualified.
  const h = harness(), original = h.deps.recipientEffects;
  h.deps.recipientEffects = async (...args) => {
    const effects = (await original(...args))!;
    return { ...effects, notices: effects.notices.map(n => ({ ...n, purpose: changeClass ? "changed_assignment" : "assignment", changeClass })) };
  };
  await h.prepare(); assert.equal((await publishSundayPlan(h.repo, h.command)).family, "committed");
  const insert = h.queries.find(q => q.sql.startsWith("INSERT INTO dispatch_publication_notice"))!;
  const columns = insert.sql.match(/dispatch_publication_notice\s*\(([^)]+)\)/)![1]!.split(",").map(c => c.trim());
  const values = Object.fromEntries(columns.map((column, i) => [column, insert.params[i]]));
  assert.equal(values.occurrence_revision, 1);
  assert.equal(values.change_class, changeClass ?? null);
  assert.equal((h.state.outbox[0] as Record<string, unknown>).occurrenceRevision, "1");
  assert.equal((h.state.outbox[0] as Record<string, unknown>).changeClass, changeClass);
});

for (const invalid of [
  { purpose: "changed_assignment", changeClass: undefined },
  { purpose: "changed_assignment", changeClass: "first_assignment" },
  { purpose: "assignment", changeClass: "changed_pickup" },
  { purpose: "cancellation", changeClass: "other_plan_change" },
  { purpose: "unexpected", changeClass: undefined },
]) test(`incompatible notice witness ${invalid.purpose}/${invalid.changeClass} aborts the publication`, async () => {
  // what_bug_this_catches: an invalid or missing class becomes a persisted intent that the worker must guess about, or a non-change notice acquires urgent change semantics.
  const h = harness(), original = h.deps.recipientEffects;
  h.deps.recipientEffects = async (...args) => {
    const effects = (await original(...args))!;
    return { ...effects, notices: effects.notices.map(n => ({ ...n,
      ...(invalid.purpose === "cancellation" ? { template: "cancellation", params: {} } : {}), ...invalid })) } as never;
  };
  await h.prepare(); assert.deepEqual(await publishSundayPlan(h.repo, h.command), { family: "temporarily_unavailable" });
  assert.equal(h.state.plans.length, 0); assert.equal(h.state.outbox.length, 0);
  assert.equal(h.state.notices.length, 0); assert.equal(h.state.receipts.size, 0);
});

test("notice and outbox retain one immutable effects snapshot across SQL awaits", async () => {
  // what_bug_this_catches: a shared effects object is changed after outbox INSERT, causing the relational notice to assert a different class/revision from the intent.
  const h = harness(), original = h.deps.recipientEffects;
  let notice: Record<string, unknown> | undefined;
  h.deps.recipientEffects = async (...args) => {
    const effects = (await original(...args))!;
    notice = effects.notices[0] as unknown as Record<string, unknown>;
    notice.purpose = "changed_assignment"; notice.changeClass = "changed_pickup";
    return effects;
  };
  const connect = h.deps.pool.connect;
  h.deps.pool.connect = async () => {
    const client = await connect();
    return { ...client, async query(sql: string, params?: unknown[]) {
      const result = await client.query(sql, params);
      if (sql.startsWith("INSERT INTO domain_outbox")) notice!.changeClass = "other_plan_change";
      return result;
    } };
  };
  await h.prepare(); assert.equal((await publishSundayPlan(h.repo, h.command)).family, "committed");
  const insert = h.queries.find(q => q.sql.startsWith("INSERT INTO dispatch_publication_notice"))!;
  const columns = insert.sql.match(/dispatch_publication_notice\s*\(([^)]+)\)/)![1]!.split(",").map(c => c.trim());
  assert.equal(insert.params[columns.indexOf("change_class")], "changed_pickup");
  assert.equal((h.state.outbox[0] as Record<string, unknown>).changeClass, "changed_pickup");
});

for (const [name, patch] of [
  ["wrong-template", { template: "assignment" }],
  ["assignment-params", { params: { leg: "outbound" } }],
  ["array-params", { params: [] }],
  ["wrong-occurrence-epoch", { occurrenceRevision: "2" }],
  ["wrong-plan-epoch", { planRevision: "999" }],
  ["foreign-tenant", { tenantId: id(80) }],
  ["foreign-subject", { aboutPersonIds: [id(81)], displayedSubjectIds: [id(81)] }],
  ["foreign-assignment", { assignmentIds: [id(82)] }],
  ["wrong-driver", { recipientAudience: "driver", recipientPersonId: id(83) }],
] as const) test(`cancellation rejects ${name} before a committed intent`, async () => {
  // what_bug_this_catches: allowing empty cancellation params must not relax stored purpose/template, historical subject/link/driver, tenant or cause epochs.
  const h = harness(), oldPerson = id(86), oldAssignment = id(87);
  h.priorAssignments.push({ assignment_id: oldAssignment, route_id: id(89), plan_id: id(88), plan_revision: 1 });
  h.priorPeople.push({ person_id: oldPerson, driver_person_id: DRIVER });
  const original = h.deps.recipientEffects;
  h.deps.recipientEffects = async (...args) => {
    const effects = (await original(...args))!;
    return { grants: [], notices: effects.notices.map(n => ({ ...n, purpose: "cancellation", template: "cancellation", params: {},
      aboutPersonIds: [oldPerson], displayedSubjectIds: [oldPerson], assignmentIds: [oldAssignment], ...patch })) } as never;
  };
  await h.prepare(); assert.deepEqual(await publishSundayPlan(h.repo, h.command), { family: "temporarily_unavailable" });
  assert.equal(h.state.plans.length, 0); assert.equal(h.state.outbox.length, 0);
  assert.equal(h.state.notices.length, 0); assert.equal(h.state.receipts.size, 0);
});

test("actual publication writes timing before recipient effects and rechecks it after all writes",async()=>{
  // what_bug_this_catches: a checked helper exists but the genuine caller never calls it, calls it too late, or accepts a replaced port after an await.
  const h=harness();await h.prepare();const timing=h.deps.assignmentTiming,effects=h.deps.recipientEffects,events:string[]=[];
  h.deps.assignmentTiming=async(...args)=>{events.push("timing");return timing(...args);};
  h.deps.recipientEffects=async(...args)=>{events.push("effects");assert.equal(h.state.timings.length,2);
    h.deps.assignmentTiming=async()=>{throw new Error("late port replacement must not run");};return effects(...args);};
  const repo=createSqlPublicationRepository(h.deps);
  assert.equal((await publishSundayPlan(repo,h.command)).family,"committed");
  assert.deepEqual(events,["timing","effects","timing"]);assert.equal(h.state.timings.length,2);
});

for(const boundary of ["timing","effects","client"] as const)for(const outcome of ["commit","rollback"] as const)
test(`actual publication retains original query through ${boundary} replacement and ${outcome}`,async()=>{
  // what_bug_this_catches: an awaited adapter replaces a shared query method,
  // suppressing later effects/receipt or escaping the original rollback scope.
  const h=harness();await h.prepare();
  let client:PublicationClient|undefined;
  const connect=h.deps.pool.connect.bind(h.deps.pool);
  h.deps.pool.connect=async()=>{client=await connect();return client;};
  const timing=h.deps.assignmentTiming,effects=h.deps.recipientEffects;
  let attempts=0,redirected=0;
  const replace=(tx:PublicationTx)=>{
    attempts++;
    if(boundary==="client"){
      assert.ok(client);const original=client.query.bind(client);
      client.query=async(sql,params)=>{redirected++;return /^(INSERT|UPDATE)/.test(sql)?{rows:[]}:original(sql,params);};
      client.release=()=>{throw new Error("replacement release must not run");};
    }else{
      const original=tx.query.bind(tx);
      Reflect.set(tx,"query",async<T extends Record<string,unknown>>(sql:string,params:readonly unknown[]=[])=>{
        redirected++;return /^(INSERT|UPDATE)/.test(sql)?[]:original<T>(sql,params);
      });
    }
  };
  if(boundary==="effects")h.deps.recipientEffects=async(...args)=>{replace(args[0]);return effects(...args);};
  else h.deps.assignmentTiming=async(...args)=>{if(attempts===0)replace(args[0]);return timing(...args);};
  const repo=createSqlPublicationRepository(h.deps);
  if(outcome==="rollback"){
    h.fault="outbox";
    await assert.rejects(publishSundayPlan(repo,h.command),/scripted outbox failure/);
    assert.equal(h.state.plans.length,0);assert.equal(h.state.grants.length,0);assert.equal(h.state.notices.length,0);
    assert.equal(h.state.outbox.length,0);assert.equal(h.state.timings.length,0);assert.equal(h.state.receipts.size,0);
    assert.equal(h.state.plan,0);assert.equal(h.state.tenant,19);assert.equal(h.queries.at(-1)?.sql,"ROLLBACK");
  }else{
    assert.equal((await publishSundayPlan(repo,h.command)).family,"committed");
    assert.equal(h.state.plans.length,1);assert.equal(h.state.timings.length,2);assert.equal(h.state.grants.length,2);
    assert.equal(h.state.notices.length,1);assert.equal(h.state.outbox.length,1);assert.equal(h.state.receipts.size,1);
    assert.equal(h.queries.at(-1)?.sql,"COMMIT");
  }
  assert.equal(attempts,1);assert.equal(redirected,0);assert.equal(h.released,3);
});

test("missing required normalizer refuses rather than committing timing-free assignments",async()=>{
  const h=harness();await h.prepare();h.deps.assignmentTiming=undefined as never;
  const repo=createSqlPublicationRepository(h.deps);
  assert.deepEqual(await publishSundayPlan(repo,h.command),{family:"temporarily_unavailable"});
  assert.equal(h.state.plans.length,0);assert.equal(h.state.outbox.length,0);assert.equal(h.state.receipts.size,0);
});

test("late canonical timing expiry after notice/receipt writes rolls back complete publication",async()=>{
  // what_bug_this_catches: the caller treats its early timing observation as permanently current through later recipient/outbox awaits.
  const h=harness();await h.prepare();const original=h.deps.assignmentTiming;let reads=0;
  h.deps.assignmentTiming=async(...args)=>++reads===1?original(...args):null;
  const repo=createSqlPublicationRepository(h.deps);
  assert.deepEqual(await publishSundayPlan(repo,h.command),{family:"temporarily_unavailable"});
  assert.equal(reads,2);assert.equal(h.state.plans.length,0);assert.equal(h.state.timings.length,0);
  assert.equal(h.state.grants.length,0);assert.equal(h.state.outbox.length,0);assert.equal(h.state.receipts.size,0);
  assert.ok(h.queries.some(q=>q.sql.startsWith("INSERT INTO command_receipt")));
  assert.equal(h.queries.at(-1)!.sql,"ROLLBACK");
});

test("actual writer captures its submitted plan before the first SQL await",async()=>{
  // what_bug_this_catches: a retained caller plan reference changes cause/actor fields after storage work starts.
  const h=harness();await h.prepare();const repo=createSqlPublicationRepository(h.deps),write=repo.writePublication;
  repo.writePublication=(tx,plan,digest)=>{const pending=write(tx,plan,digest);plan.actorId=id(88);plan.revisions.occurrence="99";return pending;};
  assert.equal((await publishSundayPlan(repo,h.command)).family,"committed");
  const insert=h.queries.find(q=>q.sql.startsWith("INSERT INTO dispatch_plan"))!;
  assert.equal(insert.params[5],ACTOR);assert.equal((h.state.outbox[0] as {occurrenceRevision:string}).occurrenceRevision,"1");
  assert.ok(h.queries.some(q=>q.sql.startsWith("INSERT INTO command_receipt")&&q.params[1]===ACTOR));
});

