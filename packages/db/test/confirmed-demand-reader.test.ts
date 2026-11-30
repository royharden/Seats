/** AUTHORED NOTRUN. Future exact target grant required; scratch suffix: dm_core.
 * Real stored demand SQL/seats_app/RLS when run. Foundation authority, equipment,
 * driver-relative household, speaker and place ports below are FICTIONAL fixtures,
 * not production principal/current-fact/publication integration or SQL race proof.
 * Requires staged0001..0005, appointed calendar006, this0007, and staged pure reader.
 * No legacy demand command/PG-support imports. No provider or server started.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { before, beforeEach, after, test } from "node:test";
import pg from "pg";
import { migrate, withTransaction, setTransactionContext, readContext, auditWritableTablesRls, type Tx } from "../src/index.ts";
import { createScratchDatabase, migrationsDir, passwords, readFixture, seedWards, ownerQuery, type Fixture, type ScratchDatabase } from "./support.ts";
import { createConfirmedDemandReader, type ConfirmedDemandPorts, type MatchingRiderFacts } from "../../domain/demand/src/matching-demand.ts";
import type { SundayMatchScope, Occupant } from "../../domain/demand/src/matching-demand-contract.ts";
const TABLES=["pickup_snapshot","ride_request","request_person","request_leg","request_rider_leg","request_answer"];
const SERIES="b4000000-0000-4000-8000-000000000001",OCCURRENCE="b4000000-0000-4000-8000-000000000002";
const PICKUP="b4000000-0000-4000-8000-000000000003",REQUEST="b4000000-0000-4000-8000-000000000004";
const ADULT="b4000000-0000-4000-8000-000000000005",CHILD="b4000000-0000-4000-8000-000000000006";
const RECEIVED="2026-10-10T14:00:00Z",CURRENT="2026-10-10T15:00:00Z";
let db:ScratchDatabase;let fixture:Fixture;let pool:pg.Pool;let facts:Map<string,MatchingRiderFacts>;
const scope=():SundayMatchScope=>({tenantId:fixture.tenant_id,occurrenceId:OCCURRENCE,inputVersion:"7"});
before(async()=>{
  db=await createScratchDatabase("dm_core");fixture=await readFixture();
  await migrate(db.ownerUrl,migrationsDir,await passwords());
  await seedWards(db.ownerUrl,fixture,RECEIVED);
  pool=new pg.Pool({connectionString:db.appUrl,max:1});
  await ownerQuery(db.ownerUrl,"INSERT INTO person(person_id,display_name,created_at) VALUES($1,'Fictional adult',$3),($2,'Fictional child',$3)",[ADULT,CHILD,RECEIVED]);
  await ownerQuery(db.ownerUrl,"INSERT INTO membership(tenant_id,person_id,capabilities) VALUES($1,$2,ARRAY['member']),($1,$3,ARRAY['member'])",[fixture.tenant_id,ADULT,CHILD]);
  await ownerQuery(db.ownerUrl,`INSERT INTO people_profile
    (tenant_id,person_id,given_name,sex,car_seat_need,account_state,created_by,created_at)
    SELECT tenant_id,person_id,'Fictional','unspecified','unknown','claimed',person_id,$1 FROM membership`,[RECEIVED]);
  for(const tenant of [fixture.tenant_id,fixture.other_tenant_id]){
    await ownerQuery(db.ownerUrl,`INSERT INTO event_series(tenant_id,series_id,label,start_local,duration_minutes,venue,effective_from,version)
      VALUES($1,$2,'Fictional Sunday','11:00',60,'Fictional venue','2026-10-11',1)`,[tenant,SERIES]);
    await ownerQuery(db.ownerUrl,`INSERT INTO occurrence(tenant_id,occurrence_id,series_id,local_date,start_local,venue,status,revision,input_version,progress_version)
      VALUES($1,$2,$3,'2026-10-11','11:00','Fictional venue','scheduled',1,7,0)`,[tenant,OCCURRENCE,SERIES]);
  }
});
after(async()=>{await pool?.end();await db?.drop();});
async function storedAnswer(person:string,by:string,value:"yes"|"no",at=CURRENT){
  await ownerQuery(db.ownerUrl,`INSERT INTO request_answer(tenant_id,answer_id,request_id,person_id,value,answered_by,recorded_by,source,received_at,command_id)
    VALUES($1,$2,$3,$4,$5,$6,$6,'web',$7,$8)`,[fixture.tenant_id,randomUUID(),REQUEST,person,value,by,at,randomUUID()]);
}
beforeEach(async()=>{
  // Only this test's fresh scratch DB. Owner seed writes are separate from reader effects.
  for(const table of ["request_answer","request_rider_leg","request_leg","request_person","ride_request","pickup_snapshot"]){
    await ownerQuery(db.ownerUrl,`DELETE FROM ${table}`);
  }
  await ownerQuery(db.ownerUrl,"UPDATE occurrence SET input_version=7,fresh_answers_from=NULL,status='scheduled'");
  for(const [tenant,actor] of [[fixture.tenant_id,fixture.actor_id],[fixture.other_tenant_id,fixture.other_actor_id]]){
    await ownerQuery(db.ownerUrl,`INSERT INTO pickup_snapshot(tenant_id,snapshot_id,person_id,address_line,source,source_revision,created_at)
      VALUES($1,$2,$3,'Fictional booked pickup','entered',NULL,$4)`,[tenant,PICKUP,actor,RECEIVED]);
    await ownerQuery(db.ownerUrl,`INSERT INTO ride_request(tenant_id,request_id,occurrence_id,requested_by,pickup_snapshot_id,confirmation_phase,version,occurrence_revision,created_command_id,received_at,created_at)
      VALUES($1,$2,$3,$4,$5,'before_ask',1,1,$6,$7,$7)`,[tenant,REQUEST,OCCURRENCE,actor,PICKUP,randomUUID(),RECEIVED]);
    for(const direction of ["outbound","return"]){
      await ownerQuery(db.ownerUrl,"INSERT INTO request_leg(tenant_id,request_id,leg,intent,state) VALUES($1,$2,$3,'required','confirmed')",[tenant,REQUEST,direction]);
    }
    for(const person of tenant===fixture.tenant_id?[actor,ADULT,CHILD]:[actor]){
      await ownerQuery(db.ownerUrl,"INSERT INTO request_person(tenant_id,request_id,person_id) VALUES($1,$2,$3)",[tenant,REQUEST,person]);
      for(const direction of ["outbound","return"]){
        await ownerQuery(db.ownerUrl,"INSERT INTO request_rider_leg(tenant_id,request_id,person_id,leg,occurrence_id,active) VALUES($1,$2,$3,$4,$5,true)",[tenant,REQUEST,person,direction,OCCURRENCE]);
      }
    }
  }
  await storedAnswer(fixture.actor_id,fixture.actor_id,"yes");
  await storedAnswer(ADULT,ADULT,"yes");await storedAnswer(CHILD,fixture.actor_id,"yes");
  // Foreign answer has the same foreign tenant on every composite membership/request FK.
  await ownerQuery(db.ownerUrl,`INSERT INTO request_answer(tenant_id,answer_id,request_id,person_id,value,answered_by,recorded_by,source,received_at,command_id)
    VALUES($1,$2,$3,$4,'yes',$4,$4,'web',$5,$6)`,
    [fixture.other_tenant_id,randomUUID(),REQUEST,fixture.other_actor_id,CURRENT,randomUUID()]);
  // Explicit declared fictional fullfacts, not inferred/default production equipment or household facts.
  const occupant=(id:string,birthDate:string):Occupant=>({id,sex:null,birthDate,role:"rider",inDriverHousehold:false,restraint:null,seatOccupyingEquipment:0,travelNeeds:[]});
  facts=new Map([[fixture.actor_id,{authorized:true,isChild:false,occupant:occupant(fixture.actor_id,"1980-01-01")}],
    [ADULT,{authorized:true,isChild:false,occupant:occupant(ADULT,"1985-01-01")}],
    [CHILD,{authorized:true,isChild:true,occupant:occupant(CHILD,"2015-01-01")}]]);
});
const ports:ConfirmedDemandPorts={
  async currentSnapshot(requested,tx){
    const context=await readContext(tx);
    if(context.tenantId!==requested.tenantId||!context.actorId)return null;
    const rows=await tx.query<{input_version:number;local_date:string;status:"scheduled"|"cancelled"|"no_meeting";fresh_answers_from:Date|null}>(
      `SELECT o.input_version,o.local_date::text,o.status,o.fresh_answers_from FROM occurrence o
       JOIN membership m ON m.tenant_id=o.tenant_id AND m.person_id=$3::uuid
       WHERE o.tenant_id=$1::uuid AND o.occurrence_id=$2::uuid`,[requested.tenantId,requested.occurrenceId,context.actorId]);
    const row=rows[0];if(!row)return null;
    // Actual stored version/date; fixture authority and fixed service-date cutoff are NOT real policy adapters.
    return {allowed:true,scope:{tenantId:context.tenantId,occurrenceId:requested.occurrenceId,inputVersion:String(row.input_version)},
      authorityRevision:"fictional-seat:"+context.actorId,status:row.status,localDate:row.local_date,
      freshAnswersFrom:row.fresh_answers_from,resolveCutoff:new Date("2026-10-11T12:30:00Z")};
  },
  async riderFacts(){return facts;},async bookedPlace(){return {available:true,place:null};},async speakerFlag(){return true;},
};
async function snapshot(){
  const rows:Record<string,unknown[]>={};
  for(const table of [...TABLES,"occurrence","command_receipt","domain_outbox"]){rows[table]=await ownerQuery(db.ownerUrl,`SELECT to_jsonb(t) AS row FROM ${table} t ORDER BY to_jsonb(t)::text`);}
  return rows;
}
async function read(requested=scope()){
  const beforeRows=await snapshot();
  const result=await withTransaction(pool,async tx=>{
    await setTransactionContext(tx,{tenantId:fixture.tenant_id,actorId:fixture.actor_id,capabilities:["member"]});
    return createConfirmedDemandReader(ports).confirmedLegsForMatching(requested,tx);
  });
  assert.deepEqual(await snapshot(),beforeRows,"reader never changes stored legs, answers, versions or queues");return result;
}
test("actual stored confirmed party has both indivisible legs",async()=>{
  const result=await read();assert.ok(result.ok);
  assert.deepEqual(result.snapshot.confirmedLegs.map(l=>l.direction),["outbound","return"]);
  for(const leg of result.snapshot.confirmedLegs){assert.equal(leg.members.length,3);assert.equal(leg.partyId,REQUEST);assert.equal(leg.place,null);}
});
test("stored adult own NO and child requester NO beat later proxy/child replies",async()=>{
  await storedAnswer(ADULT,ADULT,"no");await storedAnswer(ADULT,fixture.actor_id,"yes","2026-10-10T16:00:00Z");
  await storedAnswer(CHILD,fixture.actor_id,"no");await storedAnswer(CHILD,CHILD,"yes","2026-10-10T16:00:00Z");
  const result=await read();assert.ok(result.ok);
  for(const leg of result.snapshot.confirmedLegs){assert.deepEqual(leg.members.map(m=>m.id),[fixture.actor_id]);}
});
test("equal-time stored answer ordering uses generated recorded_seq",async()=>{
  await storedAnswer(ADULT,ADULT,"no");const result=await read();assert.ok(result.ok);
  assert.equal(result.snapshot.confirmedLegs[0]!.members.some(m=>m.id===ADULT),false);
});
test("actual SQL excludes silent, cancelled, declined and late legs",async()=>{
  for(const state of ["awaiting_confirmation","excluded_no_reply","late_pending","cancelled",null]){
    await ownerQuery(db.ownerUrl,`UPDATE request_leg SET state=$3,intent=$4,reason_class=$5 WHERE tenant_id=$1 AND request_id=$2`,
      [fixture.tenant_id,REQUEST,state,state===null?"declined":"required",state==="cancelled"?"withdrawn":null]);
    const result=await read();assert.ok(result.ok);assert.deepEqual(result.snapshot.confirmedLegs,[]);
  }
});
test("stored freshness and re-required timing hold old confirmation",async()=>{
  await ownerQuery(db.ownerUrl,"UPDATE occurrence SET fresh_answers_from=$2 WHERE tenant_id=$1",[fixture.tenant_id,"2026-10-10T15:00:01Z"]);
  assert.deepEqual(await read(),{ok:false,reason:"missing_facts"});
  await ownerQuery(db.ownerUrl,"UPDATE occurrence SET fresh_answers_from=NULL WHERE tenant_id=$1",[fixture.tenant_id]);
  await ownerQuery(db.ownerUrl,"UPDATE request_leg SET required_from=$2 WHERE tenant_id=$1 AND leg='return'",[fixture.tenant_id,"2026-10-10T15:00:01Z"]);
  assert.deepEqual(await read(),{ok:false,reason:"missing_facts"});
});
test("stored assigned/unmet obligation holds entire snapshot",async()=>{
  for(const state of ["assigned","unmet"]){
    await ownerQuery(db.ownerUrl,"UPDATE request_leg SET state=$2 WHERE tenant_id=$1 AND leg='return'",[fixture.tenant_id,state]);
    assert.deepEqual(await read(),{ok:false,reason:"current_plan_unresolved"});
  }
});
test("actual occurrence version is compared, never echoed from requested token",async()=>{
  await ownerQuery(db.ownerUrl,"UPDATE occurrence SET input_version=8 WHERE tenant_id=$1",[fixture.tenant_id]);
  assert.deepEqual(await read(),{ok:false,reason:"stale_snapshot"});
});
test("missing fictional nonnullable facts hold whole snapshot",async()=>{
  facts.get(CHILD)!.isChild=null;assert.deepEqual(await read(),{ok:false,reason:"missing_facts"});
});
test("foreign occurrence/ward scope denied and actual seats_app rows invisible without context",async()=>{
  const foreign=await ownerQuery<{count:number}>(db.ownerUrl,
    "SELECT count(*)::integer AS count FROM request_answer WHERE tenant_id=$1 AND request_id=$2 AND person_id=$3",
    [fixture.other_tenant_id,REQUEST,fixture.other_actor_id]);
  assert.equal(foreign[0]!.count,1,"owner sees a real foreign answer before app-role isolation assertions");
  assert.deepEqual(await read({...scope(),occurrenceId:randomUUID()}),{ok:false,reason:"denied"});
  assert.deepEqual(await read({...scope(),tenantId:fixture.other_tenant_id}),{ok:false,reason:"denied"});
  await withTransaction(pool,async tx=>{
    for(const table of TABLES){assert.deepEqual(await tx.query(`SELECT * FROM ${table}`),[]);}
    await setTransactionContext(tx,{tenantId:fixture.tenant_id,actorId:fixture.actor_id,capabilities:["member"]});
    for(const table of TABLES){assert.deepEqual(await tx.query(`SELECT * FROM ${table} WHERE tenant_id=$1::uuid`,[fixture.other_tenant_id]),[]);}
  });
});
test("foreign-ward INSERT is rejected by WITH CHECK with real application role",async()=>{
  await assert.rejects(withTransaction(pool,async tx=>{
    await setTransactionContext(tx,{tenantId:fixture.tenant_id,actorId:fixture.actor_id,capabilities:["member"]});
    await tx.query("INSERT INTO pickup_snapshot(tenant_id,snapshot_id,person_id,address_line,source,created_at) VALUES($1,$2,$3,'Fictional forbidden pickup','entered',$4)",
      [fixture.other_tenant_id,randomUUID(),fixture.other_actor_id,RECEIVED]);
  }),e=>typeof e==="object"&&e!==null&&"code" in e&&e.code==="42501");
});
test("all new readable/writable tables pass existing forced tenant RLS audit",async()=>{
  const audit=await auditWritableTablesRls(db.ownerUrl);assert.deepEqual(audit.findings,[]);
  for(const table of TABLES){assert.ok(audit.writable.includes(table));}
});
