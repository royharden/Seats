import assert from "node:assert/strict";
import {test} from "node:test";
import type {Tx} from "@seats/db";
import {saveSelfMissionaryFact,readSelfDriverFacts} from "../src/driver-facts.ts";
const PERSON="10000000-0000-4000-8000-000000000012",WARD="10000000-0000-4000-8000-000000000001";
test("self missionary write requires current context/member/claimed/expected profile revision, increments atomically",async()=>{
 let matches=true,queries=0;
 const tx:Tx={async query<T extends Record<string,unknown>>(sql:string,params:readonly unknown[]=[]):Promise<T[]>{
  queries++;assert.match(sql,/missionary_recorded_by = \$1::uuid/);assert.match(sql,/clock_timestamp\(\)/);
  assert.match(sql,/seats.actor_id/);assert.match(sql,/account_state = 'claimed'/);assert.match(sql,/revision = \$2/);
  assert.match(sql,/'member' = ANY\(m.capabilities\)/);assert.deepEqual(params,[PERSON,4,false]);
  return(matches?[{revision:5}]:[]) as unknown as T[];
 }};
 const actor={tenantId:WARD,actorId:PERSON,capabilities:["member"]};
 assert.deepEqual(await saveSelfMissionaryFact(tx,actor,4,false),{ok:true,value:{revision:5}});
 matches=false;const stale=await saveSelfMissionaryFact(tx,actor,4,false);assert.ok(!stale.ok&&stale.family==="version_conflict");
 assert.equal(queries,2);
});
test("unknown or client-shaped status never silently means nonmissionary",async()=>{
 const tx:Tx={query:async()=>{throw Error("must not write");}};
 const actor={tenantId:WARD,actorId:PERSON,capabilities:["member"]};
 assert.equal((await saveSelfMissionaryFact(tx,actor,4,null as unknown as boolean)).ok,false);
 assert.equal((await saveSelfMissionaryFact(tx,actor,0,false)).ok,false);
});
test("selfdriver read requires actual self attribution and time; missing stored fact is unknown",async()=>{
 let attestation:{full_time_missionary:boolean|null;recorded_by:string|null;recorded_at:string|null}={full_time_missionary:false,recorded_by:PERSON,recorded_at:"2026-10-17T12:00:00Z"};
 const tx:Tx={async query<T extends Record<string,unknown>>(sql:string):Promise<T[]>{let rows:unknown[]=[];
  if(sql.includes("AS tenant_id")&&sql.includes("AS actor_id"))rows=[{tenant_id:WARD,actor_id:PERSON}];
  else if(sql.includes("FROM membership"))rows=[{capabilities:["member"]}];
  else if(sql.includes("FROM tenant_stream"))rows=[{version:1}];
  else if(sql.includes("FROM (SELECT 1) seed"))rows=[{household_id:null,principal_household_id:null,guardian_accepted:false,guardian:[],consent:[],contacts:[],household:null,principal_household:null}];
  else if(sql.includes("full_time_missionary"))rows=[attestation];
  else if(sql.includes("FROM people_profile"))rows=[{person_id:PERSON,given_name:"Synthetic",birth_date:"1980-01-01",sex:"female",car_seat_need:"none",account_state:"claimed",message_language:"en",household_notices:true,revision:4}];
  else throw Error("unexpected SQL");return rows as T[];
 }};
 const actor={tenantId:WARD,actorId:PERSON,capabilities:["member"]};
 const positive=await readSelfDriverFacts(tx,actor,"2026-10-18","2026-10-17");assert.ok(positive.ok);assert.equal(positive.value.fullTimeMissionary,false);assert.equal(positive.value.eligibleFactsComplete,true);
 for(const change of [{full_time_missionary:null},{recorded_by:null},{recorded_at:null}]){
  attestation={full_time_missionary:false,recorded_by:PERSON,recorded_at:"2026-10-17T12:00:00Z",...change};
  const missing=await readSelfDriverFacts(tx,actor,"2026-10-18","2026-10-17");assert.ok(missing.ok);assert.equal(missing.value.fullTimeMissionary,null);assert.equal(missing.value.eligibleFactsComplete,false);
 }
});
