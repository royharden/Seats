/** Scripted same-Tx/source/persistence controls. No actual PG or rollback proof. */
import assert from "node:assert/strict";
import test from "node:test";
import { assignmentTimingDigest, type NormalizedAssignmentTiming, type ReadAssignmentTiming } from "../src/assignment-timing.ts";
import { persistPublicationAssignmentTiming } from "../src/publication-timing-writer.ts";
import type { PublicationTx, PersistedAssignment } from "../src/publication-sql.ts";
import { PublicationUnavailable, type PlanWrite } from "../src/sunday-publication.ts";

const id=(n:number)=>`20000000-0000-4000-8000-${String(n).padStart(12,"0")}`;
function harness(direction:"outbound"|"return"="outbound") {
  const assignment:PersistedAssignment={assignmentId:id(6),routeId:id(7),requestId:id(8),driverId:id(9),direction,personIds:[id(10)]};
  // These controls exercise the persistence boundary's exact consumed PlanWrite
  // fields, not solver feasibility. Full writer integration uses real solver fixtures.
  const plan={tenantId:id(1),occurrenceId:id(2),actorId:id(3),proposalId:id(4),commandId:id(12),
    revisions:{tenant:"1",input:"2",progress:"3",occurrence:"1",plan:"0",policy:"v2",config:"e".repeat(64)},seed:1,
    routes:[{offerId:`${id(13)}:${direction}`,driverId:id(9),direction,totalMinutes:20,timingQuality:"exact"}],resources:[],result:{},
    routeDetails:[{offerId:`${id(13)}:${direction}`,stops:[{placeId:"synthetic-stop",revision:1,offsetMinutes:5}],occupants:[],
      legs:[{requestId:id(8),direction,personIds:[id(10)]}]}]} as unknown as PlanWrite;
  const value:NormalizedAssignmentTiming={assignmentId:id(6),stopPosition:0,departureAt:"2026-10-18T14:00:00.000Z",
    pickupOffsetMinutes:direction==="outbound"?5:0,dropoffOffsetMinutes:direction==="outbound"?20:5,
    readyFromAt:direction==="outbound"?"2026-10-18T14:04:00.000Z":"2026-10-18T13:59:00.000Z",
    readyUntilAt:direction==="outbound"?"2026-10-18T14:06:00.000Z":"2026-10-18T14:01:00.000Z",
    promisedLegEndAt:direction==="outbound"?"2026-10-18T14:20:00.000Z":"2026-10-18T14:05:00.000Z",
    timeZone:"America/New_York",factId:id(11),sourceRevision:1,matrixRevision:"explicit-matrix-1",matrixDigest:"a".repeat(64),
    effectiveConfigRevision:plan.revisions.config,policyRevision:"explicit-timing-policy-1",policySourceRef:"synthetic-explicit-policy",
    qualification:"synthetic-fixture",projectionRevision:""};
  const sign=(v:NormalizedAssignmentTiming)=>{v.projectionRevision=assignmentTimingDigest({tenantId:plan.tenantId,occurrenceId:plan.occurrenceId,
    planId:id(5),driverId:assignment.driverId,personIds:assignment.personIds},v);return v;};
  sign(value);
  let values:readonly NormalizedAssignmentTiming[]|null=[value], rows=1, resultId=id(6), sqlError:Error|null=null, reads=0;
  let onRead:((tx:PublicationTx,read:number)=>void)|undefined;
  const writes:{sql:string;params:readonly unknown[]}[]=[],seenTx:PublicationTx[]=[];
  const tx:PublicationTx={async query<T extends Record<string,unknown>>(sql:string,params:readonly unknown[]=[]){
    writes.push({sql,params:structuredClone(params)});if(sqlError)throw sqlError;
    return Array.from({length:rows},()=>({assignment_id:resultId})) as unknown as T[];
  }};
  const read:ReadAssignmentTiming=async(actual,p,planId,assignments)=>{
    reads++;seenTx.push(actual);assert.equal(actual,tx);assert.equal(planId,id(5));
    assert.equal(p.tenantId,id(1));assert.equal(assignments[0]?.routeId,id(7));onRead?.(actual,reads);return values;
  };
  return {tx,plan,assignment,value,read,sign,writes,seenTx,get reads(){return reads;},set values(v:typeof values){values=v;},
    set rows(n:number){rows=n;},set resultId(v:string){resultId=v;},set sqlError(e:Error|null){sqlError=e;},set onRead(v:typeof onRead){onRead=v;},
    run:()=>persistPublicationAssignmentTiming(tx,plan,id(5),[assignment],read)};
}

for(const direction of ["outbound","return"] as const)test(`canonical ${direction} timing persists complete fields on original Tx and rechecks source`,async()=>{
  // what_bug_this_catches: an exported normalizer is never called, only partial timing is stored, or return pickup is inferred from outbound stop offset.
  const h=harness(direction),guard=await h.run();assert.equal(h.reads,1);assert.equal(h.writes.length,1);
  const p=h.writes[0]!.params;assert.equal(p.length,33);assert.deepEqual(p.slice(0,15),[id(1),id(2),id(6),id(7),id(5),1,id(4),id(3),1,2,3,[id(10)],id(9),direction,id(8)]);
  assert.deepEqual(p.slice(15),[0,5,h.value.departureAt,h.value.pickupOffsetMinutes,h.value.dropoffOffsetMinutes,h.value.readyFromAt,
    h.value.readyUntilAt,h.value.promisedLegEndAt,h.value.timeZone,id(11),1,h.value.matrixRevision,h.value.matrixDigest,h.value.effectiveConfigRevision,
    h.value.policyRevision,h.value.policySourceRef,h.value.qualification,h.value.projectionRevision]);
  await guard.assertCurrent();assert.equal(h.reads,2);assert.deepEqual(h.seenTx,[h.tx,h.tx]);
});

for(const kind of ["null","missing","duplicate","foreign","bad-digest","wrong-config","wrong-stop","wrong-offset","bad-window","bad-zone"] as const)
test(`unqualified ${kind} source refuses before any timing UPDATE`,async()=>{
  // what_bug_this_catches: malformed/foreign/partial port data is treated as an actual current normalized promise.
  const h=harness();
  if(kind==="null")h.values=null;
  if(kind==="missing")h.values=[];
  if(kind==="duplicate")h.values=[h.value,h.value];
  if(kind==="foreign")h.value.assignmentId=id(99);
  if(kind==="bad-digest")h.value.projectionRevision="f".repeat(64);
  if(kind==="wrong-config"){h.value.effectiveConfigRevision="b".repeat(64);h.sign(h.value);}
  if(kind==="wrong-stop"){h.value.stopPosition=1;h.sign(h.value);}
  if(kind==="wrong-offset"){h.value.pickupOffsetMinutes=6;h.sign(h.value);}
  if(kind==="bad-window"){h.value.readyUntilAt="2026-10-18T14:03:00.000Z";h.sign(h.value);}
  if(kind==="bad-zone"){h.value.timeZone="not-a-zone";h.sign(h.value);}
  await assert.rejects(h.run(),PublicationUnavailable);assert.equal(h.writes.length,0);
});

for(const kind of ["tenant","occurrence","plan","driver","person"] as const)test(`timing digest cannot cross ${kind} scope`,async()=>{
  // what_bug_this_catches: a valid-looking normalized row/digest created for another scope is persisted on this actual assignment.
  const h=harness(),scope={tenantId:h.plan.tenantId,occurrenceId:h.plan.occurrenceId,planId:id(5),driverId:h.assignment.driverId,personIds:[...h.assignment.personIds]};
  if(kind==="tenant")scope.tenantId=id(91);if(kind==="occurrence")scope.occurrenceId=id(92);
  if(kind==="plan")scope.planId=id(93);if(kind==="driver")scope.driverId=id(94);if(kind==="person")scope.personIds=[id(95)];
  h.value.projectionRevision=assignmentTimingDigest(scope,h.value);
  await assert.rejects(h.run(),PublicationUnavailable);assert.equal(h.writes.length,0);
});

for(const [rows,resultId] of [[0,id(6)],[2,id(6)],[1,id(99)]] as const)test(`actual UPDATE ${rows}/${resultId} cannot become partial success`,async()=>{
  // what_bug_this_catches: a missing/ambiguous/foreign actual row is accepted just because a timing callback returned data.
  const h=harness();h.rows=rows;h.resultId=resultId;await assert.rejects(h.run(),PublicationUnavailable);
});

test("SQL errors retain original failure for caller transaction rollback",async()=>{
  const h=harness(),error=new Error("scripted SQL denial");h.sqlError=error;await assert.rejects(h.run(),e=>e===error);
});

for(const kind of ["missing","policy-rotation","source-rotation"] as const)test(`late ${kind} is detected after stored timing and later publication awaits`,async()=>{
  // what_bug_this_catches: stale/expired policy or source becomes an irrevocable promise after an earlier observation.
  const h=harness(),guard=await h.run();
  if(kind==="missing")h.values=null;
  else {if(kind==="policy-rotation")h.value.policyRevision="rotated";else h.value.sourceRevision++;h.sign(h.value);}
  await assert.rejects(guard.assertCurrent(),PublicationUnavailable);assert.equal(h.writes.length,1);
});

test("caller mutation cannot replace captured input, rows, or bound original query method",async()=>{
  // what_bug_this_catches: retained caller references alter expected route/subjects or the normalized tuple between async updates.
  const h=harness();
  h.onRead=(_tx,n)=>{if(n===1){h.plan.tenantId=id(99);h.assignment.personIds=[id(98)];}};
  const guard=await h.run();assert.equal(h.writes[0]!.params[0],id(1));assert.deepEqual(h.writes[0]!.params[11],[id(10)]);
  h.value.matrixRevision="mutated-after-write";h.sign(h.value);
  await assert.rejects(guard.assertCurrent(),PublicationUnavailable);
});

test("missing explicit normalizer is unavailable rather than a no-op",async()=>{
  const h=harness();await assert.rejects(persistPublicationAssignmentTiming(h.tx,h.plan,id(5),[h.assignment],undefined as never),PublicationUnavailable);
  assert.equal(h.writes.length,0);
});

test("normalizer cannot swap out the captured original Tx query method",async()=>{
  const h=harness();h.onRead=(tx)=>{tx.query=async()=>{throw new Error("replaced query must not run");};};
  const guard=await h.run();await guard.assertCurrent();assert.equal(h.writes.length,1);
});

test("non-UUID request IDs cannot pass the actual UUID storage boundary",async()=>{
  // what_bug_this_catches: a legacy scripted req-UUID fixture hides invalid real SQL request identity, tempting a weaker writer guard.
  const h=harness();h.assignment.requestId=`req-${h.assignment.requestId}`;
  await assert.rejects(h.run(),PublicationUnavailable);assert.equal(h.writes.length,0);
});
