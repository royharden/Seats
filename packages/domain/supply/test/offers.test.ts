import test from "node:test";
import assert from "node:assert/strict";
import { saveDriverOffer,withdrawDriverOffer,readOwnSupply,validWindows,saveOfferPayload,type SupplyPorts,type TimingScope } from "../src/offers.ts";
import type { OfferFacts } from "../src/offer-facts.ts";
import { ScriptTx,tenant,actorId,vehicle,occurrence,actor,clock,envelope,ports,timing } from "./offer-fixture.ts";

test("save persists exact independent legs and both canonical resource identities with receipt/outbox",async()=>{
  const tx=new ScriptTx(),result=await saveDriverOffer(tx,actor,envelope(),clock,ports);
  assert.equal(result.family,"committed");assert.equal(result.committedVersion,8);assert.equal(tx.input,3);
  assert.equal(tx.reservations.length,4);assert.deepEqual(tx.legs.map(l=>l.leg),["outbound","return"]);
  assert.deepEqual(tx.reservations.map(p=>[p[2],p[3]]),[["driver",actorId],["vehicle",vehicle],["driver",actorId],["vehicle",vehicle]]);
  assert.equal(tx.outbox.length,1);assert.equal(tx.receipts.size,1);
  assert.ok(tx.log.filter(v=>v.sql.includes("supply:insert-reservation")).every(v=>v.sql.includes("'[)'")));
  assert.equal(JSON.parse(String(tx.outbox[0]![4])).deliveryConsent,"current_given");
});
test("same-key retry preserves offer ID, outcome and counts; conflicting payload cannot reapply",async()=>{
  const tx=new ScriptTx(),e=envelope(),first=await saveDriverOffer(tx,actor,e,clock,ports);
  const second=await saveDriverOffer(tx,actor,e,clock,ports);
  assert.equal(second.family,"already_applied");assert.equal(second.offerId,first.offerId);assert.equal(second.committedVersion,8);
  const conflict=await saveDriverOffer(tx,actor,{...e,payload:{...e.payload as object,show_phone_on_day:true}},clock,ports);
  assert.equal(conflict.family,"idempotency_conflict");assert.equal(tx.reservations.length,4);assert.equal(tx.outbox.length,1);
});
test("foreign ward and stale membership deny before receipt/facts or reservation access",async()=>{
  for(const foreign of [true,false]){const tx=new ScriptTx();if(!foreign)tx.current=false;
    const result=await saveDriverOffer(tx,actor,{...envelope(),tenant_context:foreign?vehicle:tenant},clock,ports);
    assert.deepEqual(result,{family:"forbidden"});assert.equal(tx.receipts.size,0);assert.equal(tx.reservations.length,0);
    assert.ok(!tx.log.some(q=>q.sql.includes("FROM command_receipt")));}
});
test("changed profile, license, vehicle, household, age and missing missionary fact are re-read and held",async()=>{
  const changes:Array<Partial<OfferFacts>>=[{account_state:"merged"},{license_attested:false},{vehicle_retired:true},
    {vehicle_revision:null},{vehicle_household_id:vehicle},{birth_date:"2012-01-01"},{full_time_missionary:null},{full_time_missionary:true},{restraint_positions:null}];
  for(const change of changes){const tx=new ScriptTx();Object.assign(tx.f!,change);
    const result=await saveDriverOffer(tx,actor,envelope(),clock,ports);
    assert.ok(["forbidden","missing_fact","known_policy_denial"].includes(result.family),JSON.stringify(change));
    assert.equal(tx.reservations.length,0);assert.equal(tx.version,7);assert.equal(tx.outbox.length,0);}
});
test("later STOP suppresses delivery authorization without becoming an app YES release",async()=>{
  const tx=new ScriptTx();tx.f!.consent_state="stopped";
  assert.equal((await saveDriverOffer(tx,actor,envelope(),clock,ports)).family,"committed");
  assert.equal(JSON.parse(String(tx.outbox[0]![4])).deliveryConsent,"not_authorized");
});
test("missing/stale/zero/overlapping/unpersistable timing never creates a reservation",async()=>{
  const variants:SupplyPorts["timing"][]=[async()=>null,async(_tx,s)=>({...timing({...s}),scope:{...s,inputVersion:s.inputVersion+1}}),
    async(_tx,s)=>{const t=timing({...s});t.windows[0]!.to=t.windows[0]!.from;return t;},
    async(_tx,s)=>{const t=timing({...s});t.windows[1]!.from=t.windows[0]!.from;return t;},
    async(_tx,s)=>{const t=timing({...s});t.windows[0]!.provenance.persistenceAllowed=false;return t;}];
  for(const source of variants){const tx=new ScriptTx();assert.equal((await saveDriverOffer(tx,actor,envelope(),clock,{...ports,timing:source})).family,"missing_fact");assert.equal(tx.reservations.length,0);assert.equal(tx.input,2);}
});
test("one-off never borrows Sunday timing; exact return-only promise saves only return",async()=>{
  const oneoff=new ScriptTx();oneoff.kind="one_off";
  assert.equal((await saveDriverOffer(oneoff,actor,envelope(),clock,ports)).family,"missing_fact");
  const tx=new ScriptTx(),e=envelope();e.payload={...e.payload as object,legs:["return"],ride_alongs:{return:{confirmed:true,person_ids:[]}}};
  assert.equal((await saveDriverOffer(tx,actor,e,clock,ports)).family,"committed");assert.equal(tx.reservations.length,2);assert.equal(tx.legs[0]!.leg,"return");
});
test("known driver/vehicle exclusion rejection rolls back local effects and returns neutral durable refusal",async()=>{
  for(const kind of ["driver","vehicle"] as const){const tx=new ScriptTx();tx.overlap=kind;
  assert.deepEqual(await saveDriverOffer(tx,actor,envelope(),clock,ports),{family:"capacity_unavailable"});
  assert.equal(tx.version,7);assert.equal(tx.input,2);assert.equal(tx.offers.length,0);assert.equal(tx.reservations.length,0);assert.equal(tx.outbox.length,0);assert.equal(tx.receipts.size,1);}
});
test("same-tenant overlap is a neutral refusal; another ward's row does not block or appear",async()=>{
  const foreign="70000000-0000-4000-8000-000000000099";
  const otherWard=new ScriptTx();
  otherWard.existing=[{tenant_id:foreign,resource_kind:"driver",resource_id:actorId,from:"2026-10-18T13:00:00Z",to:"2026-10-18T14:30:00Z"}];
  const saved=await saveDriverOffer(otherWard,actor,envelope(),clock,ports);
  assert.equal(saved.family,"committed");assert.equal(otherWard.reservations.length,4);
  assert.equal(JSON.stringify(saved).includes(foreign),false);
  assert.ok(otherWard.log.some(q=>q.sql.includes("supply:overlap-hold") && q.sql.includes("tenant_id=$1")));
  const blocked=new ScriptTx();
  blocked.existing=[{tenant_id:tenant,resource_kind:"vehicle",resource_id:vehicle,from:"2026-10-18T13:30:00Z",to:"2026-10-18T13:45:00Z"}];
  const refused=await saveDriverOffer(blocked,actor,envelope(),clock,ports);
  assert.deepEqual(refused,{family:"capacity_unavailable"});
  assert.equal(blocked.reservations.length,0);assert.equal(blocked.version,7);assert.equal(JSON.stringify(refused).includes(vehicle),false);
  const adjacent=new ScriptTx();
  adjacent.existing=[{tenant_id:tenant,resource_kind:"driver",resource_id:actorId,from:"2026-10-18T14:00:00Z",to:"2026-10-18T15:00:00Z"}];
  assert.equal((await saveDriverOffer(adjacent,actor,envelope(),clock,ports)).family,"committed");
  const raced=new ScriptTx();raced.overlap="driver";raced.deferOverlapToInsert=true;
  const hidden=await saveDriverOffer(raced,actor,envelope(),clock,ports);
  assert.deepEqual(hidden,{family:"capacity_unavailable"});
  assert.equal(JSON.stringify(hidden).includes("hidden foreign identity"),false);
  assert.equal(raced.reservations.length,0);assert.equal(raced.version,7);
});
test("undeclared restraint positions are not treated as spare capacity",async()=>{
  const tx=new ScriptTx();tx.f!.restraint_positions=null;
  const result=await saveDriverOffer(tx,actor,envelope(),clock,ports);
  assert.equal(result.family,"missing_fact");assert.equal(tx.reservations.length,0);
  assert.equal(JSON.stringify(result).includes("restraint"),false);
});
test("stale expected version cannot advance stream, input, reservations or outbox",async()=>{
  const tx=new ScriptTx();const result=await saveDriverOffer(tx,actor,{...envelope(),expected_version:6},clock,ports);
  assert.deepEqual(result,{family:"version_conflict",currentVersion:7});assert.equal(tx.version,7);assert.equal(tx.input,2);assert.equal(tx.reservations.length,0);
});
test("withdraw only releases own unpublished exact driver/vehicle commitments; published/unknown holds",async()=>{
  for(const custody of ["unpublished","published","unavailable"] as const){const tx=new ScriptTx();const saved=await saveDriverOffer(tx,actor,envelope(),clock,ports);
    const e={...envelope("50000000-0000-4000-8000-000000000002"),expected_version:8,payload:{occurrence_id:occurrence,offer_id:saved.offerId}};
    const result=await withdrawDriverOffer(tx,actor,e,clock,{...ports,publicationCustody:async()=>custody});
    assert.equal(result.family,custody==="unpublished"?"committed":"missing_fact");
    assert.equal(tx.log.filter(q=>q.sql.includes("supply:release-unpublished")).length,custody==="unpublished"?2:0);
    if(custody==="unpublished"){assert.equal((await withdrawDriverOffer(tx,actor,e,clock,ports)).family,"already_applied");assert.equal(tx.offers[0]!.status,"withdrawn");}
    else assert.equal(tx.offers[0]!.status,"confirmed");
  }
});
test("foreign offer withdrawal is neutral; self read contains no other driver's phone/profile/consent",async()=>{
  const tx=new ScriptTx();await saveDriverOffer(tx,actor,envelope(),clock,ports);
  const result=await withdrawDriverOffer(tx,actor,{...envelope("50000000-0000-4000-8000-000000000003"),expected_version:8,payload:{occurrence_id:occurrence,offer_id:vehicle}},clock,ports);
  assert.deepEqual(result,{family:"forbidden"});
  const read=await readOwnSupply(tx,actor,occurrence,clock);assert.equal(read?.tenantVersion,8);assert.equal(read?.inputVersion,"3");
  assert.ok(!JSON.stringify(read).includes("birth_date"));assert.ok(!JSON.stringify(read).includes("consent"));
  tx.version=Number.MAX_SAFE_INTEGER+1;assert.equal(await readOwnSupply(tx,actor,occurrence,clock),null);
});
test("malformed legs refuse before SQL; window source is exact scoped, never a browser field",()=>{
  assert.equal(saveOfferPayload.safeParse({...envelope().payload as object,legs:["outbound","outbound"]}).success,false);
  const scope:TimingScope={tenantId:tenant,occurrenceId:occurrence,occurrenceRevision:1,inputVersion:2,driverId:actorId,vehicleId:vehicle,legs:["return"],startPoint:"fictional",earliestLeave:"10:00"};
  assert.equal(validWindows(scope,timing(scope)),true);assert.equal(validWindows({...scope,driverId:vehicle},timing(scope)),false);
});
test("absent/unnamed/repeated occupancy never silently becomes an empty car",async()=>{
  const id="90000000-0000-4000-8000-000000000001";
  for(const ride_alongs of [undefined,{}, {outbound:{confirmed:false,person_ids:[]},return:{confirmed:true,person_ids:[]}},
    {outbound:{confirmed:true,person_ids:[id,id]},return:{confirmed:true,person_ids:[]}}]){
    assert.equal(saveOfferPayload.safeParse({...envelope().payload as object,ride_alongs}).success,false);
  }
  for(const ids of [[id],[actorId]]){const tx=new ScriptTx(),e=envelope();
    e.payload={...e.payload as object,ride_alongs:{outbound:{confirmed:true,person_ids:ids},return:{confirmed:true,person_ids:[]}}};
    assert.equal((await saveDriverOffer(tx,actor,e,clock,ports)).family,"missing_fact");assert.equal(tx.reservations.length,0);}
});
test("current named ride-alongs are stored in declared order and consume real seats/restraints",async()=>{
  const id="90000000-0000-4000-8000-000000000001";
  const tx=new ScriptTx();tx.rideAlongFacts=[{person_id:id,car_seat_need:"needed",birth_date:"2010-01-01",sex:"female",guardian:true}];
  const e=envelope();e.payload={...e.payload as object,ride_alongs:{outbound:{confirmed:true,person_ids:[id]},return:{confirmed:true,person_ids:[]}}};
  assert.equal((await saveDriverOffer(tx,actor,e,clock,ports)).family,"capacity_unavailable");
  assert.equal(tx.reservations.length,0);
  const fresh=new ScriptTx();fresh.rideAlongFacts=tx.rideAlongFacts;fresh.f!.restraint_positions=1;
  assert.equal((await saveDriverOffer(fresh,actor,e,clock,ports)).family,"committed");
  assert.equal(fresh.storedRideAlongs.length,1);assert.equal(fresh.storedRideAlongs[0]![4],id);assert.equal(fresh.storedRideAlongs[0]![2],"outbound");
  fresh.rideAlongFacts[0]!.guardian=false;
  const noGuardian=new ScriptTx();noGuardian.rideAlongFacts=fresh.rideAlongFacts;
  assert.equal((await saveDriverOffer(noGuardian,actor,e,clock,ports)).family,"missing_fact");
});
test("timing handoff captures checked intervals and nested provenance before later SQL can mutate shared adapter data",async()=>{
  // what_bug_this_catches: validating an adapter-owned alias, then persisting
  // different intervals/reference during a later command await (D52 R1).
  const tx=new ScriptTx();let result:ReturnType<typeof timing>|undefined;
  tx.onQuery=sql=>{if(sql.includes("supply:advance-stream") && result){
    result.windows[0]!.from="2026-10-18T19:00:00Z";
    result.windows[0]!.provenance.reference="mutated-after-validation";
    result.windows[0]!.provenance.persistenceAllowed=false;
    result.scope.driverId=vehicle;
  }};
  assert.equal((await saveDriverOffer(tx,actor,envelope(),clock,{...ports,timing:async(_tx,scope)=>{
    result=timing({...scope,legs:[...scope.legs]});return result;
  }})).family,"committed");
  assert.equal(tx.reservations[0]![4],"2026-10-18T13:00:00Z");
  assert.equal(tx.reservations[0]![5],"2026-10-18T14:00:00Z");
  const intent=JSON.parse(String(tx.outbox[0]![4]));
  assert.equal(intent.timingReferences[0].reference,"fictional-sunday-estimate-v1");
});
test("offer leg persists exact captured timing fact identity for normalized publication promises",async()=>{
  const tx=new ScriptTx();const ids=["90000000-0000-4000-8000-000000000001","90000000-0000-4000-8000-000000000002"];
  const result=await saveDriverOffer(tx,actor,envelope(),clock,{...ports,timing:async(_tx,scope)=>{
    const value=timing({...scope,legs:[...scope.legs]});return {...value,windows:value.windows.map((w,i)=>({...w,
      recordedFact:{factId:ids[i]!,sourceRevision:1,matrixRevision:"fictional-matrix-v1",matrixDigest:"a".repeat(64),
        effectiveConfigRevision:"b".repeat(64),departureAt:w.leg==="outbound"?"2026-10-18T13:10:00Z":"2026-10-18T17:10:00Z"}}))};
  }});
  assert.equal(result.family,"committed");
  const inserted=tx.log.filter(q=>q.sql.includes("supply:insert-leg"));assert.deepEqual(inserted.map(q=>q.params[8]),ids);
  const refs=JSON.parse(String(tx.outbox[0]![4])).timingReferences;assert.equal(refs[0].recordedFact.departureAt,"2026-10-18T13:10:00Z");
  assert.notEqual(refs[0].recordedFact.departureAt,tx.reservations[0]![4],"approach reservation bound is not a promised departure");
});

test("accepted one-off uses only its stored response window and the selected leg's trip timing",async()=>{
  const tx=new ScriptTx();tx.kind="one_off";tx.localDate="2026-10-17";
  const opens=clock.now(),closes=new Date(opens.getTime()+60000);
  tx.eventWindow={opens,closes,timezone:"America/Chicago",digest:"a".repeat(64)};
  const e=envelope();e.payload={...e.payload as object,legs:["outbound"],ride_alongs:{outbound:{confirmed:true,person_ids:[]}}};
  const source:SupplyPorts={...ports,timing:async(_tx,scope)=>{
    assert.equal(scope.eventPreviewDigest,"a".repeat(64));assert.deepEqual(scope.legs,["outbound"]);
    const recorded=timing({...scope});
    recorded.windows[0]!.from="2026-10-17T13:00:00Z";
    recorded.windows[0]!.to="2026-10-17T14:00:00Z";
    return recorded;
  }};
  const result=await saveDriverOffer(tx,actor,e,clock,source);
  assert.equal(result.family,"committed");assert.deepEqual(tx.legs.map(l=>l.leg),["outbound"]);assert.equal(tx.reservations.length,2);
  const retry=await saveDriverOffer(tx,actor,e,{now:()=>closes},source);
  assert.equal(retry.family,"already_applied");assert.equal(retry.offerId,result.offerId);assert.equal(tx.outbox.length,1);
  assert.equal((await readOwnSupply(tx,actor,occurrence,clock))?.offers[0]?.offerId,result.offerId);
  tx.revision++;
  assert.equal(await readOwnSupply(tx,actor,occurrence,clock),null);
  tx.revision--;
  tx.eventWindow.digest="b".repeat(64);
  assert.equal(await readOwnSupply(tx,actor,occurrence,clock),null);
  const receipts=structuredClone(tx.receipts);
  tx.revision=2;tx.eventWindow.digest="b".repeat(64);tx.offers[0]!.status="withdrawn";
  assert.deepEqual(await saveDriverOffer(tx,actor,e,clock,source),{family:"event_revised",commandId:e.command_id});
  assert.deepEqual(tx.receipts,receipts);assert.equal(tx.offers[0]!.status,"withdrawn");assert.equal(tx.outbox.length,1);
  tx.eventWindow.digest="a".repeat(64);
  assert.equal((await saveDriverOffer(tx,actor,e,clock,source)).family,"event_revised");
  // R1 receipts retained the digest only.
  delete tx.receipts.get(e.command_id)!.result.eventRevision;
  tx.eventWindow.digest="b".repeat(64);
  const historical=structuredClone(tx.receipts);
  assert.equal((await saveDriverOffer(tx,actor,e,clock,source)).family,"event_revised");
  assert.deepEqual(tx.receipts,historical);assert.equal(tx.outbox.length,1);
  tx.eventWindow=null;
  assert.equal((await saveDriverOffer(tx,actor,e,clock,source)).family,"forbidden");
});
test("one-off refuses uninvited, early, closed, and cutoff crossed during writes",async()=>{
  const now=clock.now().getTime();
  for(const mode of ["uninvited","early","closed","crossed","revoked"]){
    const tx=new ScriptTx();tx.kind="one_off";
    tx.eventWindow=mode==="uninvited"?null:{opens:new Date(now+(mode==="early"?1:-1)),
      closes:new Date(now+(mode==="closed"?0:100)),timezone:"UTC",digest:"a".repeat(64)};
    let instant=now;
    tx.onQuery=sql=>{if(mode==="crossed" && sql.includes("supply:insert-offer"))instant=now+100;
      if(mode==="revoked" && sql.includes("supply:insert-offer"))tx.eventWindow=null;};
    const result=await saveDriverOffer(tx,actor,envelope(),{now:()=>new Date(instant)},ports);
    assert.equal(result.family,(mode==="uninvited" || mode==="revoked")?"forbidden":"cutoff_closed",mode);
    assert.equal(tx.offers.length,0);assert.equal(tx.reservations.length,0);assert.equal(tx.outbox.length,0);assert.equal(tx.version,7);
  }
});
