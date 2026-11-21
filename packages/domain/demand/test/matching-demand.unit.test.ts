/** Synthetic ports/query recorder only. Never SQL, tenant auth, RLS or publication proof. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Tx } from "@seats/db";
import { createConfirmedDemandReader, type ConfirmedDemandPorts, type DemandSnapshotGrant, type MatchingRiderFacts,
  type MatchingRiderRequestContext } from "../src/matching-demand.ts";
import type { Occupant } from "../src/matching-demand-contract.ts";
import { createRestrictedMatchingRiderFacts, type RestrictedRiderSelection } from "../../../../apps/api/src/dispatch/rider-facts.ts";
const scope={tenantId:"ward",occurrenceId:"sunday",inputVersion:"canonical:7"};
const at=new Date("2026-10-10T14:00:00Z");
function fixture() {
  let reads=0;
  const queries:{sql:string;params:readonly unknown[]}[]=[];
  const grant:DemandSnapshotGrant={allowed:true,scope:{...scope},authorityRevision:"authority:1",status:"scheduled",localDate:"2026-10-11",freshAnswersFrom:null,resolveCutoff:new Date("2026-10-11T12:30:00Z"),occurrenceRevision:4};
  const legs=["outbound","return"].map(leg=>({request_id:"request",requested_by:"adult",pickup_snapshot_id:"booked",confirmation_phase:"before_ask",received_at:at,leg,state:"confirmed",required_from:null as Date|null,occurrence_revision:4}));
  const riders=[{person_id:"adult",subject_present:true,member:true,active:true},{person_id:"child",subject_present:true,member:false,active:true}];
  const answers=[{person_id:"adult",answered_by:"adult",value:"yes",received_at:at,recorded_seq:"1"},{person_id:"child",answered_by:"adult",value:"yes",received_at:at,recorded_seq:"2"}];
  const occupant=(id:string):Occupant=>({id,sex:null,birthDate:null,role:"rider",inDriverHousehold:false,restraint:null,seatOccupyingEquipment:0,travelNeeds:[]});
  // All nonnullable facts are EXPLICIT fixture values, not production defaults.
  const facts=new Map<string,MatchingRiderFacts>([["adult",{authorized:true,isChild:false,occupant:occupant("adult")}],["child",{authorized:true,isChild:true,occupant:occupant("child")}]]);
  const factCalls:{grant:DemandSnapshotGrant;tx:Tx;requesterId:string;personIds:readonly string[];context:Readonly<MatchingRiderRequestContext>}[]=[];
  const ports:ConfirmedDemandPorts={
    async currentSnapshot(){reads++;return grant;},async riderFacts(grant,tx,requesterId,personIds,context){factCalls.push({grant,tx,requesterId,personIds,context});return facts;},
    async bookedPlace(){return {available:true,place:null};},async speakerFlag(){return true;},
  };
  const tx:Tx={async query(sql,params=[]){queries.push({sql,params});assert.equal(params[0],scope.tenantId);
    if(sql.includes("FROM ride_request")){assert.equal(params[1],scope.occurrenceId);return structuredClone(legs) as never;}
    if(sql.includes("FROM request_person")){assert.equal(params[1],"request");assert.equal(params[3],scope.occurrenceId);return structuredClone(riders) as never;}
    if(sql.includes("FROM request_answer"))return structuredClone(answers) as never;
    throw Error("unexpected query");}};
  return {grant,legs,riders,answers,facts,factCalls,ports,tx,queries,reads:()=>reads,run:()=>createConfirmedDemandReader(ports).confirmedLegsForMatching(scope,tx)};
}
test("confirmed indivisible party has separate stable direction IDs and no contact projection",async()=>{
  const f=fixture();const result=await f.run();assert.equal(result.ok,true);
  if(result.ok){assert.deepEqual(result.snapshot.scope,scope);assert.deepEqual(result.snapshot.confirmedLegs.map(l=>l.legId),["request:outbound","request:return"]);
    for(const leg of result.snapshot.confirmedLegs){assert.deepEqual(leg.members.map(m=>m.id),["adult","child"]);assert.equal(leg.partyId,"request");assert.equal(leg.place,null);assert.equal(leg.speakerFlag,true);assert.equal(leg.members[0]!.sex,null);assert.equal(leg.members[0]!.birthDate,null);}}
  assert.equal(f.reads(),2);assert.doesNotMatch(JSON.stringify(result),/phone|address|display_name/);
});
for(const change of ["denied","ward","occurrence","version","cancelled"]){test(`snapshot ${change} refuses before SQL`,async()=>{
  const f=fixture();if(change==="denied")f.ports.currentSnapshot=async()=>null;
  if(change==="ward")f.grant.scope.tenantId="foreign";if(change==="occurrence")f.grant.scope.occurrenceId="foreign";
  if(change==="version")f.grant.scope.inputVersion="stale";if(change==="cancelled")f.grant.status="cancelled";
  assert.equal((await f.run()).ok,false);assert.equal(f.queries.length,0);
});}
test("SQL requires confirmed actionable legs, excluding silence/cancel/declined/late states",async()=>{
  const f=fixture();f.legs.length=0;const result=await f.run();assert.deepEqual(result,{ok:true,snapshot:{scope,confirmedLegs:[]}});
  assert.match(f.queries[0]!.sql,/l.intent='required'/);assert.match(f.queries[0]!.sql,/l.state IN \('confirmed','assigned','unmet'\)/);
});
for(const state of ["assigned","unmet"]){test(`live ${state} obligations hold entire snapshot`,async()=>{
  const f=fixture();f.legs[1]!.state=state;assert.deepEqual(await f.run(),{ok:false,reason:"current_plan_unresolved"});
  assert.equal(f.queries.length,1);
});}
test("confirmed aggregate without current rider YES is a hold, never an empty successful obligation",async()=>{
  const f=fixture();f.answers.length=0;assert.deepEqual(await f.run(),{ok:false,reason:"missing_facts"});
});
test("current own NO excludes adult while child follows requester; no silent seat invented",async()=>{
  const f=fixture();f.answers[0]!.value="no";
  const result=await f.run();assert.ok(result.ok);assert.deepEqual(result.snapshot.confirmedLegs[0]!.members.map(m=>m.id),["child"]);
});
test("fresh Sunday revision invalidates old confirmation",async()=>{
  const f=fixture();f.grant.freshAnswersFrom=new Date(at.getTime()+1);assert.deepEqual(await f.run(),{ok:false,reason:"missing_facts"});
});
test("re-required return cannot borrow old outbound YES",async()=>{
  const f=fixture();f.legs[1]!.required_from=new Date(at.getTime()+1);assert.deepEqual(await f.run(),{ok:false,reason:"missing_facts"});
});
for(const missing of ["age","occupant","household","equipment","speaker","place","subject-profile","active"]){test(`missing ${missing} holds complete snapshot`,async()=>{
  const f=fixture();if(missing==="age")f.facts.get("child")!.isChild=null;
  if(missing==="occupant")f.facts.get("child")!.occupant=null;
  if(missing==="household")delete (f.facts.get("child")!.occupant as Partial<Occupant>).inDriverHousehold;
  if(missing==="equipment")delete (f.facts.get("child")!.occupant as Partial<Occupant>).seatOccupyingEquipment;
  if(missing==="speaker")f.ports.speakerFlag=async()=>null;if(missing==="place")f.ports.bookedPlace=async()=>({available:false});
  if(missing==="subject-profile")f.riders[1]!.subject_present=false;if(missing==="active")f.riders[1]!.active=false;
  assert.deepEqual(await f.run(),{ok:false,reason:"missing_facts"});
});}

test("current authorized dependent needs a tenant profile, never an invented principal membership", async () => {
  const f = fixture(); assert.equal(f.riders[1]!.member, false);
  const result = await f.run(); assert.ok(result.ok); assert.deepEqual(result.snapshot.confirmedLegs[0]!.members.map(p => p.id), ["adult", "child"]);
  const query = f.queries.find(q => q.sql.includes("FROM request_person"))!;
  assert.match(query.sql, /LEFT JOIN people_profile/); assert.doesNotMatch(query.sql, /JOIN membership/);
  f.facts.get("child")!.authorized = false;
  assert.deepEqual(await f.run(), { ok: false, reason: "missing_facts" }, "profile existence alone grants no current request authority");
});
test("authority/revision change after projection discards all output",async()=>{
  const f=fixture();let n=0;f.ports.currentSnapshot=async()=>++n===1?f.grant:{...f.grant,scope:{...scope,inputVersion:"changed"}};
  assert.deepEqual(await f.run(),{ok:false,reason:"stale_snapshot"});
});
test("query or adapter failure stays neutral",async()=>{
  const f=fixture();f.ports.riderFacts=async()=>{throw Error("private phone address SQL");};assert.deepEqual(await f.run(),{ok:false,reason:"unavailable"});
});

test("rider facts receive the exact stored request, independent direction and revision in the same Tx",async()=>{
  // Regression: a four-argument call silently denied the real restricted adapter.
  const f=fixture();const result=await f.run();assert.ok(result.ok);
  assert.equal(f.factCalls.length,2);
  assert.deepEqual(f.factCalls.map(call=>call.context),[
    {requestId:"request",direction:"outbound",occurrenceRevision:4},
    {requestId:"request",direction:"return",occurrenceRevision:4},
  ]);
  for(const call of f.factCalls){assert.equal(call.tx,f.tx);assert.equal(call.requesterId,"adult");
    assert.deepEqual(call.personIds,["adult","child"]);assert.deepEqual(call.grant.scope,scope);
    assert.ok(Object.isFrozen(call.context));assert.ok(Object.isFrozen(call.personIds));
    assert.equal("planId" in call.context,false);assert.equal("routeId" in call.context,false);}
});

test("the actual canonical restricted adapter sees the fifth stored context and denies missing purpose",async()=>{
  // Exercise the real parser seam without fabricating authority or a source seal.
  const f=fixture();const selections:RestrictedRiderSelection[]=[];
  f.ports.riderFacts=createRestrictedMatchingRiderFacts({qualification:"synthetic-fixture",expectedSources:new Map(),
    async currentAuthority(actualTx,selection){assert.equal(actualTx,f.tx);selections.push(structuredClone(selection));return null;}});
  assert.deepEqual(await f.run(),{ok:false,reason:"missing_facts"});
  assert.deepEqual(selections,[{...scope,requestId:"request",direction:"outbound",occurrenceRevision:"4",personIds:["adult","child"]}]);
});

for(const revision of [undefined,null,0,-1,1.5,"4",Number.MAX_SAFE_INTEGER+1]){
  test(`missing or malformed stored occurrence revision ${String(revision)} never fabricates context`,async()=>{
    const f=fixture();Object.assign(f.legs[0]!,{occurrence_revision:revision});
    assert.deepEqual(await f.run(),{ok:false,reason:"missing_facts"});assert.equal(f.factCalls.length,0);
  });
}

test("a foreign stored occurrence revision is refused before reading rider facts",async()=>{
  const f=fixture();f.legs[0]!.occurrence_revision=5;
  assert.deepEqual(await f.run(),{ok:false,reason:"stale_snapshot"});assert.equal(f.factCalls.length,0);
});

test("stored context never substitutes a grant revision for a missing leg revision",async()=>{
  const f=fixture();assert.equal(f.grant.occurrenceRevision,4);
  delete (f.legs[0] as Partial<typeof f.legs[number]>).occurrence_revision;
  assert.deepEqual(await f.run(),{ok:false,reason:"missing_facts"});assert.equal(f.factCalls.length,0);
});

test("stored context comes from the leg even when an older snapshot port omits its revision",async()=>{
  const f=fixture();delete f.grant.occurrenceRevision;
  const result=await f.run();assert.ok(result.ok);assert.equal(f.factCalls[0]!.context.occurrenceRevision,4);
});

for(const field of ["request_id","leg"] as const){
  test(`missing or invalid stored ${field} never selects rider facts`,async()=>{
    const f=fixture();Object.assign(f.legs[0]!,{[field]:field==="leg"?"sideways":null});
    assert.deepEqual(await f.run(),{ok:false,reason:"missing_facts"});assert.equal(f.factCalls.length,0);
  });
}

test("a final occurrence revision change discards the completed projection",async()=>{
  const f=fixture();let reads=0;
  f.ports.currentSnapshot=async()=>++reads===1?f.grant:{...f.grant,occurrenceRevision:5};
  assert.deepEqual(await f.run(),{ok:false,reason:"stale_snapshot"});
});

test("source household membership preserves explicit null and clones all nested member facts",async()=>{
  // Regression: the provisional bool-only projection rejected null and stripped membership.
  const f=fixture();const adult=f.facts.get("adult")!.occupant!,child=f.facts.get("child")!.occupant!;
  adult.inDriverHousehold=null;adult.householdMembership={householdId:null,sourceRevision:"explicit-no-household:1"};
  child.inDriverHousehold=null;child.householdMembership={householdId:"actual-child-household",sourceRevision:"household-source:4"};
  child.restraint={kind:"booster_seat",suppliedBy:"rider"};child.travelNeeds=[{code:"synthetic-folding-equipment",representable:true}];
  const expected=structuredClone([adult,child]);
  const result=await f.run();assert.ok(result.ok);
  for(const leg of result.snapshot.confirmedLegs){assert.deepEqual(leg.members,expected);
    assert.notEqual(leg.members[0],adult);assert.notEqual(leg.members[0]!.householdMembership,adult.householdMembership);
    assert.notEqual(leg.members[1]!.householdMembership,child.householdMembership);
    assert.notEqual(leg.members[1]!.restraint,child.restraint);assert.notEqual(leg.members[1]!.travelNeeds,child.travelNeeds);
    assert.notEqual(leg.members[1]!.travelNeeds[0],child.travelNeeds[0]);}
  child.householdMembership!.householdId="mutated";child.restraint!.kind="infant_seat";
  Object.assign(child.travelNeeds[0]!,{code:"mutated"});adult.householdMembership!.sourceRevision="mutated";
  for(const leg of result.snapshot.confirmedLegs)assert.deepEqual(leg.members,expected);
  const outbound=result.snapshot.confirmedLegs[0]!.members[1]!,returned=result.snapshot.confirmedLegs[1]!.members[1]!;
  assert.notEqual(outbound,returned);assert.notEqual(outbound.householdMembership,returned.householdMembership);
});

test("nested occupant facts are captured before subsequent query awaits",async()=>{
  const f=fixture();const child=f.facts.get("child")!.occupant!;
  child.inDriverHousehold=null;child.householdMembership={householdId:null,sourceRevision:"before-answer-query"};
  const original=f.tx.query.bind(f.tx);let changed=false;
  f.tx.query=async(sql,params)=>{const rows=await original(sql,params);
    if(sql.includes("FROM request_answer")&&!changed){changed=true;child.householdMembership!.sourceRevision="after-answer-query";}
    return rows as never;};
  const result=await f.run();assert.ok(result.ok);
  assert.equal(result.snapshot.confirmedLegs[0]!.members[1]!.householdMembership!.sourceRevision,"before-answer-query");
});

for(const missing of ["membership","household-id","source-revision","empty-source","malformed-membership","household-type","unknown-relative"]){
  test(`malformed or missing source household fact ${missing} holds the whole snapshot`,async()=>{
    const f=fixture();const child=f.facts.get("child")!.occupant!;
    child.inDriverHousehold=null;child.householdMembership={householdId:null,sourceRevision:"qualified-source"};
    if(missing==="membership")delete child.householdMembership;
    if(missing==="household-id")delete (child.householdMembership as Partial<NonNullable<Occupant["householdMembership"]>>).householdId;
    if(missing==="source-revision")delete (child.householdMembership as Partial<NonNullable<Occupant["householdMembership"]>>).sourceRevision;
    if(missing==="empty-source")child.householdMembership!.sourceRevision=" ";
    if(missing==="malformed-membership")Object.assign(child,{householdMembership:null});
    if(missing==="household-type")Object.assign(child.householdMembership!,{householdId:false});
    if(missing==="unknown-relative")Object.assign(child,{inDriverHousehold:undefined});
    assert.deepEqual(await f.run(),{ok:false,reason:"missing_facts"});
  });
}

for(const malformed of ["missing-fact","foreign-extra-fact","foreign-occupant","bad-date","unsafe-equipment","restraint","travel-needs"]){
  test(`malformed or foreign rider fact ${malformed} fails closed`,async()=>{
    const f=fixture();const child=f.facts.get("child")!.occupant!;
    if(malformed==="missing-fact")f.facts.delete("child");
    if(malformed==="foreign-extra-fact")f.facts.set("foreign",{...f.facts.get("child")!,occupant:{...child,id:"foreign"}});
    if(malformed==="foreign-occupant")child.id="foreign";
    if(malformed==="bad-date")child.birthDate="2026-02-31";
    if(malformed==="unsafe-equipment")child.seatOccupyingEquipment=Number.MAX_SAFE_INTEGER+1;
    if(malformed==="restraint")Object.assign(child,{restraint:{kind:"adult-seat",suppliedBy:"rider"}});
    if(malformed==="travel-needs")Object.assign(child,{travelNeeds:[{code:"need",representable:null}]});
    assert.deepEqual(await f.run(),{ok:false,reason:"missing_facts"});
  });
}
