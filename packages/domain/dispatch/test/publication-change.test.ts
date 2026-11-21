import test from "node:test";
import assert from "node:assert/strict";
import { classifyPersistedPublicationPromises } from "../src/publication-change.ts";
import { id, seal, promise } from "./publication-change.fixture.ts";

test("only persisted pickup instant or ready window changes select changed_pickup",()=>{
 const old=promise();
 for(const field of ["readyFromAt","readyUntilAt"]as const){const next=promise(true);next.timing={...next.timing,[field]:field==="readyFromAt"?"2026-10-18T14:03:00Z":"2026-10-18T14:07:00Z"};seal(next);
  assert.equal(classifyPersistedPublicationPromises([old],[next],[id(10)]),"changed_pickup");}
 const next=promise(true);next.timing={...next.timing,pickupOffsetMinutes:5.5};next.stops=[{...next.stops[0]!,offsetMinutes:5.5},next.stops[1]!];seal(next);
 assert.equal(classifyPersistedPublicationPromises([old],[next],[id(10)]),"changed_pickup");
});
test("actual driver, vehicle or route changes with unchanged pickup use other_plan_change",()=>{
 for(const field of ["driver","vehicle","stop","aboard"]as const){const old=promise(),next=promise(true);
  if(field==="driver")next.driverId=id(20);if(field==="vehicle")next.vehicleId=id(21);
  if(field==="stop")next.stops=[next.stops[0]!,{...next.stops[1]!,placeId:"changed-venue"}];
  if(field==="aboard")next.occupants=[...next.occupants,{segment:0,personId:id(22),role:"ride_along"}];seal(next);
  assert.equal(classifyPersistedPublicationPromises([old],[next],[id(10)]),"other_plan_change",field);
 }
});
test("new assignment/plan/route evidence editions without semantic change are not a changed promise",()=>{
 const old=promise(),next=promise(true);next.timing={...next.timing,sourceRevision:2,factId:id(12),matrixRevision:"new-edition",policyRevision:"new-policy",matrixDigest:"c".repeat(64)};seal(next);
 assert.equal(classifyPersistedPublicationPromises([old],[next],[id(10)]),"unchanged");
});
test("missing/new subject, changed request/direction and duplicate lineage remain unknown",()=>{
 for(const defect of ["person","request","direction","duplicate"]as const){const old=promise(),next=promise(true);
  if(defect==="person")next.personIds=[id(20)];if(defect==="request")next.requestId=id(21);if(defect==="direction")next.direction="return";seal(next);
  assert.equal(classifyPersistedPublicationPromises([old],defect==="duplicate"?[next,next]:[next],[id(10)]),null,defect);
 }
});
test("a pickup change cannot short-circuit a later foreign-tenant lineage failure",()=>{
 const old=promise(),next=promise(true);next.timing={...next.timing,pickupOffsetMinutes:5.5};next.stops=[{...next.stops[0]!,offsetMinutes:5.5},next.stops[1]!];seal(next);
 const otherOld=promise(),otherNext=promise(true);otherOld.requestId=otherNext.requestId=id(30);otherOld.personIds=otherNext.personIds=[id(31)];otherOld.occupants=otherNext.occupants=[{segment:1,personId:id(31),role:"rider"}];otherOld.assignmentId=id(32);otherOld.timing={...otherOld.timing,assignmentId:id(32)};otherNext.assignmentId=id(33);otherNext.timing={...otherNext.timing,assignmentId:id(33)};otherNext.tenantId=id(34);seal(otherOld);seal(otherNext);
 assert.equal(classifyPersistedPublicationPromises([old,otherOld],[next,otherNext],[id(10),id(31)]),null);
});
test("invalid persisted timing/digest/route facts cannot be classified with a default",()=>{
 for(const defect of ["digest","clock","stop","occupants"]as const){const old=promise(),next=promise(true);
  if(defect==="digest")next.timing={...next.timing,projectionRevision:"f".repeat(64)};
  if(defect==="clock"){next.timing={...next.timing,promisedLegEndAt:"2026-10-18T14:20:00Z"};seal(next);}
  if(defect==="stop")next.stops=[];if(defect==="occupants")next.occupants=[next.occupants[0]!,next.occupants[0]!];
  assert.equal(classifyPersistedPublicationPromises([old],[next],[id(10)]),null,defect);
 }
});

test("internally matching foreign scope or mixed plan rows cannot join another subject's comparison",()=>{
 const old=promise(),next=promise(true),foreignOld=promise(),foreignNext=promise(true);
 for(const p of [foreignOld,foreignNext]){p.tenantId=id(40);p.requestId=id(41);p.personIds=[id(42)];
  p.occupants=[{segment:1,personId:id(42),role:"rider"}];seal(p);}
 assert.equal(classifyPersistedPublicationPromises([old,foreignOld],[next,foreignNext],[id(10),id(42)]),null);
 foreignOld.tenantId=foreignNext.tenantId=old.tenantId;foreignOld.planId=id(43);seal(foreignOld);seal(foreignNext);
 assert.equal(classifyPersistedPublicationPromises([old,foreignOld],[next,foreignNext],[id(10),id(42)]),null);
});

test("return pickup timing is compared independently without borrowing the outbound promise",()=>{
 const old=promise(),next=promise(true);
 for(const p of [old,next]){p.direction="return";p.occupants=[{segment:0,personId:id(10),role:"rider"}];
  p.timing={...p.timing,pickupOffsetMinutes:0,dropoffOffsetMinutes:5,readyFromAt:"2026-10-18T13:59:00Z",readyUntilAt:"2026-10-18T14:01:00Z",promisedLegEndAt:"2026-10-18T14:05:00Z"};seal(p);}
 assert.equal(classifyPersistedPublicationPromises([old],[next],[id(10)]),"unchanged");
 next.timing={...next.timing,readyUntilAt:"2026-10-18T14:02:00Z"};seal(next);
 assert.equal(classifyPersistedPublicationPromises([old],[next],[id(10)]),"changed_pickup");
});
