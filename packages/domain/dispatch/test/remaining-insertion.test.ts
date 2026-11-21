/** Pure algorithm fixtures, not actual PG, qualified-source or driver actions. */
import test from "node:test";
import assert from "node:assert/strict";
import { computeRemainingInsertion, type RemainingInsertionInput } from "../src/remaining-insertion.ts";
import { recordedMatrixDigest, planningConfigRevision } from "../src/recorded-matrix-source.ts";
import { assignmentTimingDigest, validNormalizedTiming } from "../src/assignment-timing.ts";
import { acceptedPolicy, POLICY_V2 } from "../../../policy/src/version.ts";
import type { Occupant } from "../../../policy/src/types.ts";
import type { MatrixEntry, PlaceRef } from "../../../geo/src/index.ts";
import { id, promise, seal } from "./publication-change.fixture.ts";

const clock=(minute:number)=>`2026-10-18T14:${String(minute).padStart(2,"0")}:00.000Z`;
const point=(placeId:string):PlaceRef=>({placeId,revision:1});
const person=(n:number):Occupant=>({id:id(n),sex:"male",birthDate:"1990-01-01",role:"rider",inDriverHousehold:false,
  restraint:null,seatOccupyingEquipment:0,travelNeeds:[]});
function cell(from:string,to:string,duration:number):MatrixEntry{return{from:point(from),to:point(to),profile:"car",departureBucket:"2026-10-18T14",
 result:{provider:"geoapify",product_version:"recorded-test-v1",coordinate_revision:1,profile:"car",departure_bucket:"2026-10-18T14",
  generated_at:clock(0),freshness_expires_at:clock(8),storage_policy_id:"synthetic-test-only",persistence_allowed:true,attribution:"Fictional recorded matrix",
  result:{seconds:duration*60,measured:true}}};}
function pin(x:RemainingInsertionInput){x.matrixDigest=recordedMatrixDigest(x.matrix);x.effectiveConfigRevision=planningConfigRevision(x.configRevision,x.matrix);return x;}
function fixture():RemainingInsertionInput{
 const p=promise(), existing=person(10), target=person(20);
 return pin({tenantId:p.tenantId,occurrenceId:p.occurrenceId,candidatePlanId:id(30),occurrenceRevision:1,inputVersion:1,progressVersion:2,now:clock(5),
  source:{sourceRevision:"actual-fixture-source-1",observedAt:clock(4),validUntil:clock(8)},
  offer:{offerId:id(40),driver:{id:p.driverId,sex:"male",birthDate:"1980-01-01",licenseAttested:true,fullTimeMissionary:false},
   vehicle:{vehicleId:p.vehicleId,declaredSeats:6,restraintPositions:[],providedRestraints:[],supportedNeeds:[]},direction:"outbound",
   origin:point("driver-home"),departureBucket:"2026-10-18T14",rideAlongs:[],householdId:id(41),
   conditions:{directionMatches:true,withinTimeWindow:true,driverAvailable:true,vehicleAvailable:true,membershipActive:true,requiredFacts:[]}},
  context:{occurrenceDate:"2026-10-18",policy:acceptedPolicy(POLICY_V2,{actor:"fictional-operator",acceptedAt:"2026-10-01T12:00:00Z"}),
   relationships:{guardianLinks:[],spouses:[],blocks:[]}},promises:[p],
  route:{initialAboard:[existing.id],stops:[{stopId:"venue",board:[],alight:[existing.id]}],occupants:{[existing.id]:existing}},
  stops:[{stopId:"venue",position:1,dwellMinutes:0}],
  progress:{reported:[{assignmentId:p.assignmentId,direction:"outbound",progressVersion:2,
   people:[{personId:existing.id,latest:"boarded",eventId:id(102)}],location:{stopPosition:0,eventId:id(101)},
   events:[{command_id:id(101),actor_id:p.driverId,kind:"arrived",stop_position:0,person_id:null,progress_version:1,recorded_at:clock(5),occurrence_revision:1,input_version:1,plan_revision:1,authority_revision:"current-driver-1"},
    {command_id:id(102),actor_id:p.driverId,kind:"boarded",stop_position:0,person_id:existing.id,progress_version:2,recorded_at:clock(5),occurrence_revision:1,input_version:1,plan_revision:1,authority_revision:"current-driver-1"}],
   qualification:"unqualified",qualifiedBounds:null}],qualified:{knowledge:"known",origin:"remaining",onboardPersonIds:[existing.id],observedAt:clock(5),validUntil:clock(8)},
   origin:point("booked-pickup"),departureAt:clock(5),sourceRevision:"qualified-bridge-fixture-not-mounted"},
  matrix:{matrixRevision:"matrix-current-1",venuePlaceId:"venue",venuePlaceRevision:1,matrixProfile:"car",matrixProvenance:"synthetic_external_estimate",
   matrixEntries:[cell("booked-pickup","new-pickup",2),cell("new-pickup","venue",2)]},matrixDigest:"",configRevision:"config-current-1",effectiveConfigRevision:"",
  policy:{revision:"timing-policy-1",sourceRef:"qualified-fixture-policy",qualification:"synthetic-fixture",readyWindowBeforeMs:30000,readyWindowAfterMs:30000,
   graceAfterFinalPromisedLegMs:60000,effectiveFrom:clock(0),effectiveTo:"2026-10-18T15:00:00Z"},
  target:{leg:{legId:id(21),partyId:id(22),requestId:id(23),direction:"outbound",members:[target],place:point("new-pickup"),required:true,speakerFlag:false},
   assignmentId:id(24),factId:id(25),sourceRevision:1,bounds:{sourceRevision:"target-timing-1",observedAt:clock(4),validUntil:clock(8)},
   pickupFrom:clock(5),pickupUntil:clock(9),dropoffFrom:clock(9),dropoffUntil:clock(12),reservationFrom:clock(0),reservationUntil:"2026-10-18T15:00:00Z",
   dwellMinutes:0,timeZone:"America/New_York"}});
}

test("computes real directional travel, waits for existing promise, derives target timing and preserves immutable inputs",()=>{
 const x=fixture(), before=structuredClone(x), r=computeRemainingInsertion(x);assert.equal(r.kind,"candidate");
 if(r.kind!=="candidate")return;
 assert.equal(r.schedule[0]!.at,clock(7));assert.equal(r.schedule[1]!.at,clock(10));
 assert.equal(r.targetTiming.pickupOffsetMinutes,2);assert.equal(r.targetTiming.dropoffOffsetMinutes,5);
 assert.equal(r.targetTiming.readyFromAt,"2026-10-18T14:06:30.000Z");assert.equal(r.targetTiming.promisedLegEndAt,clock(10));
 assert.equal(r.validUntil,clock(8));assert.deepEqual(r.preservedPromises,x.promises);assert.deepEqual(x,before);
 assert.ok(validNormalizedTiming(r.targetTiming));assert.equal(r.targetTiming.projectionRevision,assignmentTimingDigest({tenantId:x.tenantId,occurrenceId:x.occurrenceId,
  planId:x.candidatePlanId,personIds:x.target.leg.members.map(p=>p.id),driverId:x.offer.driver.id},r.targetTiming));
 assert.deepEqual(computeRemainingInsertion(x),r);assert.doesNotMatch(JSON.stringify(r),/mayAcceptOwnInsertion|allow.*true|phone|cookie|session/);
});

test("impossible detour or real dwell cannot shift the existing rider's end",()=>{
 // what_bug_this_catches: fresh target timing silently moves an already announced promise.
 for(const dwell of [false,true]){const x=fixture();if(dwell)x.target.dwellMinutes=3;else x.matrix.matrixEntries[0]!.result.result.seconds=7*60;
  pin(x);assert.equal(computeRemainingInsertion(x).kind,"hold");}
});

test("a target ready window cannot displace an existing future pickup to make an insertion fit",()=>{
 // what_bug_this_catches: the planner keeps the final venue time but delays another party's already promised pickup.
 const x=fixture(),report=x.progress.reported[0]!;
 x.now=x.progress.departureAt=x.progress.qualified!.observedAt=clock(3);
 x.source.observedAt=x.target.bounds.observedAt=clock(2);
 x.route.initialAboard=[];x.progress.qualified!.onboardPersonIds=[];
 x.route.stops=[{stopId:"existing-pickup",board:[id(10)],alight:[]},{stopId:"venue",board:[],alight:[id(10)]}];
 x.stops=[{stopId:"existing-pickup",position:0,dwellMinutes:0},{stopId:"venue",position:1,dwellMinutes:0}];
 report.people[0]!.latest="not_boarded";
 report.events=report.events.map(e=>({...e,recorded_at:clock(3),...(e.person_id?{kind:"not_boarded"as const}:{})}));
 x.target.pickupFrom=clock(3);x.target.pickupUntil=clock(6);
 x.matrix.matrixEntries=[cell("booked-pickup","new-pickup",1),cell("new-pickup","booked-pickup",2),
  cell("booked-pickup","booked-pickup",0),cell("new-pickup","venue",2)];pin(x);
 assert.deepEqual(computeRemainingInsertion(x),{kind:"hold",reason:"no_preserving_insertion"});
});

for(const change of ["missing","wrong_revision","wrong_direction","different_hour","stale","future","unqualified","config","digest"])
 test(`matrix/config ${change} cannot produce a candidate`,()=>{
  // what_bug_this_catches: unknown directional cells, stale cache or a claimed config bypasses qualification.
  const x=fixture(),c=x.matrix.matrixEntries[0]!;
  if(change==="missing")x.matrix.matrixEntries=x.matrix.matrixEntries.slice(1);
  if(change==="wrong_revision")c.from.revision=2;
  if(change==="wrong_direction")[c.from,c.to]=[c.to,c.from];
  if(change==="different_hour")c.departureBucket=c.result.departure_bucket="2026-10-18T13";
  if(change==="stale")c.result.freshness_expires_at=clock(5);
  if(change==="future")c.result.generated_at=clock(6);
  if(change==="unqualified")c.result.persistence_allowed=false;
  if(!["unqualified","config","digest"].includes(change))pin(x);
  if(change==="config")x.configRevision="different-config";
  if(change==="digest")x.matrixDigest="0".repeat(64);
  assert.equal(computeRemainingInsertion(x).kind,"hold");
 });

for(const change of ["missing","unknown","origin","expired","future","onboard","report_unknown","old_event","foreign_actor","plan","revision"])
 test(`progress ${change} does not become qualified remaining facts`,()=>{
  // what_bug_this_catches: an unqualified driver report or stale identity is cast into an insertable route.
  const x=fixture(),q=x.progress.qualified!;
  if(change==="missing")x.progress.qualified=null;
  if(change==="unknown")q.knowledge="unknown";
  if(change==="origin")x.progress.origin=null;
  if(change==="expired")q.validUntil=x.now;
  if(change==="future")q.observedAt=clock(6);
  if(change==="onboard")q.onboardPersonIds=[];
  if(change==="report_unknown")x.progress.reported[0]!.people[0]!.latest="unknown";
  if(change==="old_event"){const r=x.progress.reported[0]!;r.events=[...r.events,{...r.events[1]!,command_id:id(103),kind:"alighted",progress_version:3}];x.progressVersion=r.progressVersion=3;}
  if(change==="foreign_actor")x.progress.reported[0]!.events[1]!.actor_id=id(99);
  if(change==="plan")x.progress.reported[0]!.events[1]!.plan_revision=2;
  if(change==="revision")x.progress.reported[0]!.progressVersion=3;
  assert.equal(computeRemainingInsertion(x).kind,"hold");
 });

for(const change of ["policy","grace","reservation","ready","timing","clock","source_expiry","no_policy_acceptance","capacity"])
 test(`actual ${change} constraint cannot be defaulted or stretched`,()=>{
  const x=fixture();
  if(change==="policy")x.policy.effectiveTo=clock(5);
  if(change==="grace")x.policy.effectiveTo="2026-10-18T14:10:59Z";
  if(change==="reservation")x.target.reservationUntil=clock(10);
  if(change==="ready")x.target.pickupUntil=clock(7);
  if(change==="timing")x.target.dropoffUntil=clock(9);
  if(change==="clock")x.progress.departureAt=clock(4);
  if(change==="source_expiry")x.source.validUntil=x.now;
  if(change==="no_policy_acceptance")x.context.policy=null;
  if(change==="capacity")x.offer.vehicle.declaredSeats=2;
  assert.equal(computeRemainingInsertion(x).kind,"hold");
 });

test("shifted or wrong-driver/vehicle/foreign-direction existing promises cannot be copied as unchanged",()=>{
 for(const field of ["end","driver","vehicle","direction","scope"]){const x=fixture(),p=x.promises[0]!;
  if(field==="end")p.timing={...p.timing,promisedLegEndAt:clock(11),dropoffOffsetMinutes:11};
  if(field==="driver")p.driverId=id(88);if(field==="vehicle")p.vehicleId=id(88);if(field==="direction")p.direction="return";
  if(field==="scope")p.tenantId=id(88);seal(p);assert.equal(computeRemainingInsertion(x).kind,"hold");
 }
});

test("an existing party split or shuttled across separate intervals is refused before insertion",()=>{
 // what_bug_this_catches: globally present names pass while party members travel different or repeated intervals.
 for(const shuttle of [false,true]){const x=fixture(),p=x.promises[0]!,other=person(11);
  p.personIds=[id(10),other.id];p.occupants=[{segment:1,personId:id(10),role:"rider"},{segment:1,personId:other.id,role:"rider"}];seal(p);
  x.route.occupants={...x.route.occupants,[other.id]:other};
  const report=x.progress.reported[0]!;x.progressVersion=report.progressVersion=3;
  report.people=[...report.people,{personId:other.id,latest:shuttle?"boarded":"not_boarded",eventId:id(103)}];
  report.events=[...report.events,{...report.events[1]!,command_id:id(103),person_id:other.id,kind:shuttle?"boarded":"not_boarded",progress_version:3}];
  if(shuttle){x.route.initialAboard=[id(10),other.id];x.route.stops=[{stopId:"off",board:[],alight:[id(10),other.id]},
   {stopId:"again",board:[id(10),other.id],alight:[]},{stopId:"venue",board:[],alight:[id(10),other.id]}];
   p.stops=[{position:0,placeId:"booked-pickup",revision:1,offsetMinutes:5},{position:1,placeId:"booked-pickup",revision:1,offsetMinutes:5},
    {position:2,placeId:"venue",revision:1,offsetMinutes:10}];
  }else x.route.stops=[{stopId:"late-board",board:[other.id],alight:[]},{stopId:"venue",board:[],alight:[id(10),other.id]}];
  seal(p);x.stops=x.route.stops.map((s,position)=>({stopId:s.stopId,position,dwellMinutes:0}));
  x.matrix.matrixEntries=[...x.matrix.matrixEntries,cell("booked-pickup","booked-pickup",0),cell("new-pickup","booked-pickup",2)];pin(x);
  x.progress.qualified!.onboardPersonIds=[...x.route.initialAboard];assert.equal(computeRemainingInsertion(x).kind,"hold");
 }
});

test("complete existing and target parties travel as whole parties and canonical capacity still applies",()=>{
 const x=fixture(),p=x.promises[0]!,other=person(11),targetOther=person(26),report=x.progress.reported[0]!;
 p.personIds=[id(10),other.id];p.occupants=[...p.occupants,{segment:1,personId:other.id,role:"rider"}];seal(p);
 x.route.occupants={...x.route.occupants,[other.id]:other};x.route.initialAboard=[id(10),other.id];x.route.stops[0]!.alight=[id(10),other.id];
 x.progress.qualified!.onboardPersonIds=[id(10),other.id];x.progressVersion=report.progressVersion=3;
 report.people=[...report.people,{personId:other.id,latest:"boarded",eventId:id(103)}];
 report.events=[...report.events,{...report.events[1]!,command_id:id(103),person_id:other.id,progress_version:3}];
 x.target.leg.members=[...x.target.leg.members,targetOther];
 const result=computeRemainingInsertion(x);assert.equal(result.kind,"candidate");
 if(result.kind==="candidate")assert.deepEqual(result.route.stops[0]!.board,[id(20),id(26)]);
 x.offer.vehicle.declaredSeats=4;assert.equal(computeRemainingInsertion(x).kind,"hold");
});

test("each directional cell uses its actual departure hour after travel crosses an hour boundary",()=>{
 // what_bug_this_catches: every segment borrows the morning/origin departure bucket despite a later hour.
 const shift=(value:unknown):unknown=>typeof value==="string"&&value.startsWith("2026-10-18T")&&Number.isFinite(Date.parse(value))
  ?new Date(Date.parse(value)+54*60000).toISOString():Array.isArray(value)?value.map(shift)
   :value&&typeof value==="object"?Object.fromEntries(Object.entries(value).map(([k,v])=>[k,shift(v)])):value;
 const x=shift(fixture())as RemainingInsertionInput;seal(x.promises[0]!);
 const later=x.matrix.matrixEntries[1]!;later.departureBucket=later.result.departure_bucket="2026-10-18T15";pin(x);
 const r=computeRemainingInsertion(x);assert.equal(r.kind,"candidate");
 if(r.kind==="candidate")assert.equal(r.schedule[0]!.at,"2026-10-18T15:01:00.000Z");
 later.departureBucket=later.result.departure_bucket="2026-10-18T14";pin(x);assert.equal(computeRemainingInsertion(x).kind,"hold");
});

function returnFixture(){const x=fixture(),p=x.promises[0]!;x.offer.direction=x.target.leg.direction=p.direction="return";
 p.stops=[{position:0,placeId:"booked-pickup",revision:1,offsetMinutes:10},{position:1,placeId:"driver-home",revision:1,offsetMinutes:15}];
 p.timing={...p.timing,stopPosition:0,pickupOffsetMinutes:0,readyFromAt:clock(0),readyUntilAt:clock(1)};p.occupants=[{segment:0,personId:id(10),role:"rider"}];seal(p);
 x.route.stops=[{stopId:"old-drop",board:[],alight:[id(10)]},{stopId:"driver-end",board:[],alight:[]}];
 x.stops=[{stopId:"old-drop",position:0,dwellMinutes:0},{stopId:"driver-end",position:1,dwellMinutes:0}];
 x.progress.origin=point("venue");x.progress.reported[0]!.direction="return";
 x.target.pickupFrom=clock(4);x.target.pickupUntil=clock(6);x.target.dropoffFrom=clock(5);x.target.dropoffUntil=clock(14);
 x.matrix.matrixEntries=[cell("venue","new-pickup",2),cell("new-pickup","booked-pickup",2),cell("booked-pickup","driver-home",2),
  cell("venue","booked-pickup",2),cell("booked-pickup","new-pickup",2),cell("new-pickup","driver-home",2)];return pin(x);}

test("return boards at actual venue origin, computes dropoff separately and uses stable position tie order",()=>{
 const x=returnFixture(),r=computeRemainingInsertion(x);assert.equal(r.kind,"candidate");if(r.kind!=="candidate")return;
 assert.equal(r.direction,"return");assert.equal(r.insertionPosition,0);assert.equal(r.targetTiming.pickupOffsetMinutes,0);
 assert.equal(r.targetTiming.dropoffOffsetMinutes,2);assert.equal(r.targetTiming.promisedLegEndAt,clock(7));
 assert.equal(r.schedule.at(-1)!.at,clock(15));assert.equal(x.promises[0]!.timing.promisedLegEndAt,clock(10));
 const moved=returnFixture();moved.progress.origin=point("somewhere-after-venue");assert.equal(computeRemainingInsertion(moved).kind,"hold");
});

test("outbound cannot borrow return direction, and output cannot mutate the input snapshot",()=>{
 const x=fixture();x.target.leg.direction="return";assert.equal(computeRemainingInsertion(x).kind,"hold");
 const normal=fixture(),r=computeRemainingInsertion(normal);assert.equal(r.kind,"candidate");if(r.kind!=="candidate")return;
 r.targetTiming.readyFromAt=clock(0);assert.equal(normal.promises[0]!.timing.readyFromAt,clock(4));
});

// what_bug_this_catches: independent reviewer0275 found completed riders silently reboarded at historical pickup.
test("terminal alighted state cannot be reinterpreted as an unboarded future pickup",()=>{
 const x=fixture(),report=x.progress.reported[0]!;
 x.now=x.progress.departureAt=x.progress.qualified!.observedAt=clock(3);
 x.source.observedAt=x.target.bounds.observedAt=clock(2);
 x.route.initialAboard=[];x.progress.qualified!.onboardPersonIds=[];
 x.route.stops=[{stopId:"existing-pickup",board:[id(10)],alight:[]},{stopId:"venue",board:[],alight:[id(10)]}];
 x.stops=[{stopId:"existing-pickup",position:0,dwellMinutes:0},{stopId:"venue",position:1,dwellMinutes:0}];
 report.people[0]!.latest="alighted";report.people[0]!.eventId=id(103);x.progressVersion=report.progressVersion=3;
 report.events=[{...report.events[0]!,recorded_at:clock(1)}, {...report.events[1]!,recorded_at:clock(2)},
  {...report.events[1]!,command_id:id(103),kind:"alighted",progress_version:3,recorded_at:clock(3)}];
 x.target.pickupFrom=clock(3);x.target.pickupUntil=clock(6);
 x.matrix.matrixEntries=[cell("booked-pickup","new-pickup",1),cell("new-pickup","booked-pickup",1),cell("booked-pickup","venue",2),
 cell("booked-pickup","booked-pickup",0),cell("new-pickup","venue",2)];pin(x);
 const r=computeRemainingInsertion(x);assert.equal(r.kind,"hold");
});
