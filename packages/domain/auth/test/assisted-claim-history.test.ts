import assert from "node:assert/strict";
import test from "node:test";
import type { Tx } from "@seats/db";
import {projectClaimedAssistedHistory} from "../src/assisted-claim-history.ts";
import type {HistoryLeg} from "../../history/projection.ts";
const id=(n:number)=>"b0000000-0000-4000-8000-"+String(n).padStart(12,"0");
const tenant=id(1), subject=id(2), account=id(3);
test("current attached subject receives projected history; former steward and revoked reload see none",async()=>{
 for(const mode of ["subject","former","revoked"] as const){
  const identity={userId:id(mode==="former"?8:6),sessionId:id(mode==="former"?9:7)};
  let reads=0,sourceReads=0;
  const tx:Tx={async query<T extends Record<string,unknown>>(_sql:string,params?:readonly unknown[]){
   assert.deepEqual(params,[identity.sessionId,identity.userId,tenant,subject]);reads++;
   return (mode==="former" || (mode==="revoked"&&reads===2) ? [] : [{subject_id:subject,account_id:account}]) as unknown as T[];
  }};
  const leg:HistoryLeg={id:"ride",subjectId:subject,householdId:"original",sunday:"2026-10-25",direction:"home",
   lastShownAt:"2026-10-25T16:00:00Z",driverFirstName:"Jo",vehicle:"van",pickupAddress:null,annotation:"assigned",
   requestedById:null,phone:"private"};
  const result=await projectClaimedAssistedHistory(tx,identity,tenant,subject,{
   async readLegs(got,ward,person){assert.equal(got,tx);assert.equal(ward,tenant);assert.equal(person,subject);
    sourceReads++;return [leg,{...leg,id:"foreign",subjectId:id(99)}];}
  },{viewedOn:"2026-10-28"});
  if(mode==="subject"){assert.equal(result?.outcome,"allowed");if(result?.outcome==="allowed"){
   assert.deepEqual(result.value.map(r=>r.id),["ride"]);assert.ok(!Object.hasOwn(result.value[0]!,"phone"));
  }}else assert.equal(result,null);
  assert.equal(sourceReads,mode==="former"?0:1);
 }
});
