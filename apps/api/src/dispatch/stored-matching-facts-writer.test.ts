import { previewOneOffEvent } from "../../../../packages/domain/calendar/src/one-off-event.ts";
/** Pure protocol tests with scripted SQL. These do not execute PostgreSQL,
 * establish runtime/source authority, accept a packet or prove a journey. */
import assert from "node:assert/strict";
import test from "node:test";
import { canonicalDigest } from "../../../../packages/shared/src/digest.ts";
import { bookedPickupDigest } from "../../../../packages/domain/demand/src/selected-request-data.ts";
import { recordedMatrixDigest, planningConfigRevision, type RecordedMatrixSource } from "../../../../packages/domain/dispatch/src/recorded-matrix-source.ts";
import type { PublicationTx } from "../../../../packages/domain/dispatch/src/publication-sql.ts";
import { provisionStoredMatchingFacts, StoredMatchingFactsUnavailable, type MatchingSourcePacket, type MatchingWriterTransactionIdentity } from "./stored-matching-facts-writer.ts";

const id=(n:number)=>`10000000-0000-4000-8000-${String(n).padStart(12,"0")}`;
const at=(h:string)=>`2026-10-18T${h}:00.000Z`;
type Row=Record<string,unknown>;
const draft={label:"Evening event",localDate:"2026-10-18",startLocal:"03:30",timezone:"UTC",durationMinutes:20,
  destination:{label:"Hall",placeId:"venue",revision:1},deadlines:{requestOpensAt:at("00:10"),confirmationClosesAt:at("01:30"),
  publishAt:at("02:00"),requestClosesAt:at("02:30")},driverOfferWindow:{opensAt:at("00:05"),closesAt:at("01:45")}};
function fixture(event=false) {
  const booked={tenantId:id(1),snapshotId:id(5),personId:id(4),addressLine:"Unit 4 — immutable synthetic booking",source:"entered" as const,sourceRevision:null};
  const matrix:RecordedMatrixSource={matrixRevision:"synthetic-matrix-1",venuePlaceId:"venue",venuePlaceRevision:1,matrixProfile:"drive",
    matrixProvenance:"synthetic_external_estimate",matrixEntries:[{from:{placeId:"driver-home",revision:1},to:{placeId:"venue",revision:1},
      profile:"drive",departureBucket:"2026-10-18T03",result:{provider:"geoapify",product_version:"synthetic-routing-1",coordinate_revision:1,
        profile:"drive",departure_bucket:"2026-10-18T03",generated_at:at("00:00"),freshness_expires_at:at("05:00"),
        storage_policy_id:"synthetic-only",persistence_allowed:true,attribution:"Synthetic external estimate; no provider call",
        result:{seconds:600,measured:true}}}]};
  const party={personId:id(4),profileRevision:1,membershipRevision:"7",householdId:null,householdRevision:null};
  const driver={personId:id(8),profileRevision:2,membershipRevision:"9",householdId:id(9),householdRevision:2};
  const p:MatchingSourcePacket={schema:"seats.matching-source-packet.v1",tenantId:id(1),occurrenceId:id(2),actorId:id(3),
    expectedOccurrenceRevision:1,expectedInputVersion:2,source:{fixtureRef:"synthetic-explicit",authorityRef:"synthetic-operation-ref",revision:1,
      qualification:"synthetic-fixture",provenance:"synthetic_fixture",provenanceRef:"fictional complete packet",
      acceptedBy:id(10),acceptedAt:at("00:00"),acceptanceAuthorityRef:"scripted acceptance; not real approval",effectiveFrom:at("00:00"),effectiveTo:at("05:00")},
    context:{sourceInputVersion:1,configRevision:"synthetic-config-1",configAuthorityRef:"synthetic-config-authority",matrixRevision:matrix.matrixRevision,
      matrixDigest:recordedMatrixDigest(matrix),matrixAuthorityRef:"synthetic-matrix-authority",effectiveConfigRevision:planningConfigRevision("synthetic-config-1",matrix),policyDigest:"a".repeat(64)},
    request:{requestId:id(6),version:3,requestedBy:id(4),pickupSnapshotId:id(5),snapshotDigest:bookedPickupDigest(booked),party:[party]},
    operation:{sourceRef:"synthetic-operation",speakerFlag:false,standingReviewValidUntil:null,replaces:null},
    place:{sourceRef:"synthetic-geocode",placeId:"booked-place",placeRevision:1,precision:"exact",confirmedAt:at("00:30"),
      productVersion:"synthetic-geocode-1",storagePolicyId:"synthetic-only",coordinateRevision:1,replaces:null,
      providerResult:{schema:"seats.booked-pickup-place.v1",selectedCandidateId:"selected",geocode:{provider:"geoapify",product_version:"synthetic-geocode-1",
        coordinate_revision:1,profile:"geocode",departure_bucket:null,generated_at:at("00:00"),freshness_expires_at:at("05:00"),storage_policy_id:"synthetic-only",
        persistence_allowed:true,attribution:"Fictional geocode; no maps workflow",result:[{candidateId:"selected",matchKind:"address_point",
          houseNumber:"4",street:"Fictional Street",locality:"Fictional Town",postcode:"00000",formatted:"4 Fictional Street",lat:40,lon:-75,confidence:0.99}]}}},
    timings:[{factId:id(11),sourceRef:"synthetic-driver-timing",driver,vehicleId:id(12),vehicleRevision:3,setupUpdatedAt:at("00:00"),leg:"outbound",
      startPoint:"Explicit driver start",earliestLeave:"02:00",originPlaceId:"driver-home",originPlaceRevision:1,destinationPlaceId:"venue",destinationPlaceRevision:1,
      departureAt:at("03:00"),reservationFrom:at("02:50"),reservationTo:at("03:30"),approachMinutes:10,returnMinutes:5,bufferMinutes:5,
      generatedAt:at("00:00"),freshnessExpiresAt:at("05:00"),provenanceRef:"Explicit synthetic driver timing"}]};
  if(event){
    p.schema="seats.one-off-matching-source-packet.v1";
    p.eventPreviewDigest=previewOneOffEvent(draft,at("00:00")).digest;
    const first=matrix.matrixEntries[0]!;
    matrix.matrixEntries=[first,{...first,from:first.to,to:first.from,departureBucket:"2026-10-18T04",
      result:{...first.result,departure_bucket:"2026-10-18T04"}}];
    p.context.matrixDigest=recordedMatrixDigest(matrix);
    p.context.effectiveConfigRevision=planningConfigRevision(p.context.configRevision,matrix);
    p.timings=[...p.timings,{...p.timings[0]!,factId:id(14),sourceRef:"return-timing",leg:"return",
      startPoint:"Event hall",earliestLeave:"03:55",originPlaceId:"venue",destinationPlaceId:"driver-home",
      departureAt:at("04:00"),reservationFrom:at("03:50"),reservationTo:at("04:30")}];
  }
  const q:MatchingWriterTransactionIdentity={operationAuthorityRef:"scripted grant; no actual authorization",loginRole:"synthetic_owner",database:"seats_scratch_source23",
    databaseOid:"123",systemIdentifier:"456",serverAddress:"127.0.0.1",serverPort:5432,backendPid:10,transactionId:"111",acceptedPacketDigest:canonicalDigest(p)};
  const request:Row={tenant_id:id(1),occurrence_id:id(2),request_id:id(6),version:3,occurrence_revision:1,requested_by:id(4),pickup_snapshot_id:id(5),
    confirmation_phase:"in_window",person_id:id(4),address_line:booked.addressLine,source:"entered",source_revision:null,party_ids:[id(4)],
    legs:[{leg:"outbound",intent:"required",state:"confirmed"}],answers:[{value:"yes",recorded_seq:"1"}]};
  const subjects:Row[]=[{person_id:id(4),profile_revision:1,membership_revision:"7",household_id:null,household_revision:null}];
  const context:Row={source_input_version:1,config_revision:p.context.configRevision,config_authority_ref:p.context.configAuthorityRef,policy_digest:p.context.policyDigest,
    held:false,matrix_revision:matrix.matrixRevision,matrix_digest:p.context.matrixDigest,matrix_authority_ref:p.context.matrixAuthorityRef,
    venue_place_id:matrix.venuePlaceId,venue_place_revision:matrix.venuePlaceRevision,matrix_profile:matrix.matrixProfile,
    matrix_entries:matrix.matrixEntries,matrix_provenance:matrix.matrixProvenance};
  const driverRow:Row={person_id:id(8),profile_revision:2,membership_revision:"9",household_id:id(9),household_revision:2,
    vehicle_revision:3,setup_updated_at:at("00:00"),setup_exact_milliseconds:true,departure_date:"2026-10-18",departure_local:"03:00:00",occurrence_date:"2026-10-18",timezone:"UTC"};
  const state={now:at("01:00"),transactionId:"111",role:"synthetic_owner",superuser:true,backendPid:10,isolation:"read committed",input:2,
    eventRevision:1,eventDigest:p.eventPreviewDigest,request,subjects,context,driverRow,driverMissing:false,afterWrite:false,afterAdvance:false,
    oldOperation:[] as Row[],oldPlace:[] as Row[],hook:(_sql:string,_args:readonly unknown[])=>{}};
  const calls:{sql:string;args:readonly unknown[]}[]=[];
  const tx:PublicationTx=Object.freeze({async query<T extends Row>(sql:string,args:readonly unknown[]=[]):Promise<T[]> {
    calls.push({sql,args:structuredClone(args)}); state.hook(sql,args); let rows:Row[]=[];
    const marker=/\/\* matching23:([a-z-]+) \*\//.exec(sql)?.[1];
    if(marker==="identity") rows=[{database:q.database,database_oid:q.databaseOid,system_identifier:q.systemIdentifier,server_address:q.serverAddress,
      server_port:q.serverPort,backend_pid:state.backendPid,transaction_id:state.transactionId,login_role:state.role,actor_role:state.role,superuser:state.superuser,
      can_login:true,isolation:state.isolation,read_only:"off",context_tenant:p.tenantId,context_actor:p.actorId,database_now:state.now}];
    else if(marker==="occurrence") rows=[{tenant_id:p.tenantId,occurrence_id:p.occurrenceId,revision:1,input_version:state.input,status:"scheduled",kind:event?"one_off":"sunday"}];
    else if(marker==="event-edition") rows=[{tenant_id:p.tenantId,occurrence_id:p.occurrenceId,revision:state.eventRevision,
      input_version:state.input,preview_digest:state.eventDigest,draft,recorded_at:at("00:00")}];
    else if(marker==="request") rows=[state.request];
    else if(marker==="subjects") rows=state.subjects;
    else if(marker==="context") rows=[state.context];
    else if(marker==="accepted-identity") rows=[{id:p.source.acceptedBy}];
    else if(marker==="driver") rows=state.driverMissing?[]:[event?{...state.driverRow,departure_local:String(args[3]).slice(11,19)}:state.driverRow];
    else if(marker==="current-operation") rows=state.oldOperation;
    else if(marker==="current-place") rows=state.oldPlace;
    else if(marker==="captured-request") rows=[{occurrence_id:p.occurrenceId,pickup_snapshot_id:p.request.pickupSnapshotId}];
    else if(marker==="insert-source"||marker==="insert-operation"||marker==="insert-place") {state.afterWrite=true;rows=[{revision:String(p.source.revision)}];}
    else if(marker==="insert-timing") {state.afterWrite=true;rows=[{fact_id:args[1]}];}
    else if(marker==="revoke") {state.afterWrite=true;rows=[{revision:args[3]}];}
    else if(marker==="advance") {state.afterAdvance=true;state.input++;rows=[{input_version:state.input}];}
    else assert.ok(["authority","input","lock-requests","lock-offers","resource","capture-request"].includes(marker??""),`Unexpected SQL: ${marker}`);
    return structuredClone(rows) as T[];
  }});
  return {p,q,tx,state,calls,repin(){q.acceptedPacketDigest=canonicalDigest(p);},run(){return provisionStoredMatchingFacts(tx,q,p);}};
}

test("source23 binds genuine parser bytes, booked digest, canonical lock order and distinct source/aggregate epochs",async()=>{
  const h=fixture(),result=await h.run();
  assert.equal(result.snapshotDigest,h.p.request.snapshotDigest); assert.equal(result.inputVersion,3);
  assert.deepEqual(result.operation,{sourceRef:h.p.operation.sourceRef,revision:"1",qualification:"synthetic-fixture"});
  const markers=h.calls.map(c=>/matching23:([a-z-]+)/.exec(c.sql)?.[1]);
  assert.ok(markers.indexOf("authority")<markers.indexOf("occurrence"));
  assert.ok(markers.indexOf("occurrence")<markers.indexOf("input"));
  assert.ok(markers.indexOf("lock-offers")<markers.indexOf("resource"));
  assert.ok(markers.indexOf("driver")<markers.indexOf("insert-source"));
  assert.deepEqual(h.calls.filter(c=>c.sql.includes("matching23:resource")).map(c=>c.args),[["driver",id(8)],["vehicle",id(12)]]);
  const timing=h.calls.find(c=>c.sql.includes("matching23:insert-timing"))!;
  assert.equal(timing.args.length,39); assert.equal(timing.args[7],1,"geometry epoch remains the unchanged context source epoch");
  const source=h.calls.find(c=>c.sql.includes("matching23:insert-source"))!;
  assert.equal(source.args[5],3,"caused fact packet receives the new aggregate epoch");
  assert.equal(source.args[7],h.q.acceptedPacketDigest);
  assert.equal(h.calls.find(c=>c.sql.includes("matching23:insert-operation"))?.args[11],false,"explicit known false is preserved");
  assert.equal(h.state.subjects[0]?.household_id,null,"unknown household is not converted into a nonhousehold assertion");
  assert.ok(!h.calls.some(c=>/\b(?:BEGIN|COMMIT|ROLLBACK)\b/.test(c.sql)));
  assert.ok(!h.calls.some(c=>/UPDATE\s+(?:public\.)?(?:membership|people_profile|supply_driver_setup|household)\b/.test(c.sql)));
});

for (const [name,change] of [
  ["unknown speaker",(h:ReturnType<typeof fixture>)=>{(h.p.operation as unknown as Row).speakerFlag=null;}],
  ["standing review manufactured",(h:ReturnType<typeof fixture>)=>{(h.p.operation as unknown as Row).standingReviewValidUntil=at("04:00");}],
  ["live source label",(h:ReturnType<typeof fixture>)=>{(h.p.source as unknown as Row).qualification="accepted-configuration";}],
  ["missing driver timing",(h:ReturnType<typeof fixture>)=>{h.p.timings=[];}],
  ["absent provenance",(h:ReturnType<typeof fixture>)=>{h.p.source.provenanceRef="";}],
  ["booked digest differs",(h:ReturnType<typeof fixture>)=>{h.p.request.snapshotDigest="b".repeat(64);}],
  ["wrong request version",(h:ReturnType<typeof fixture>)=>{h.state.request.version=4;}],
  ["actual standing request",(h:ReturnType<typeof fixture>)=>{h.state.request.confirmation_phase="standing";}],
  ["profile address substitution",(h:ReturnType<typeof fixture>)=>{h.state.request.address_line="A later profile address";}],
  ["party revision changed",(h:ReturnType<typeof fixture>)=>{h.state.subjects[0]!.profile_revision=2;}],
  ["missing current driver",(h:ReturnType<typeof fixture>)=>{h.state.driverMissing=true;}],
  ["household revision changed",(h:ReturnType<typeof fixture>)=>{h.state.driverRow.household_revision=3;}],
  ["retimed setup",(h:ReturnType<typeof fixture>)=>{h.state.driverRow.setup_updated_at=at("00:01");}],
  ["wrong physical vehicle revision",(h:ReturnType<typeof fixture>)=>{h.state.driverRow.vehicle_revision=4;}],
  ["source epoch changed",(h:ReturnType<typeof fixture>)=>{h.state.context.source_input_version=2;}],
  ["config authority changed",(h:ReturnType<typeof fixture>)=>{h.state.context.config_authority_ref="other";}],
  ["provider metadata missing",(h:ReturnType<typeof fixture>)=>{h.p.place.providerResult.geocode.attribution="";}],
  ["unconfirmed candidate",(h:ReturnType<typeof fixture>)=>{h.p.place.providerResult.selectedCandidateId="missing";}],
  ["future source",(h:ReturnType<typeof fixture>)=>{h.p.timings[0]!.generatedAt=at("02:00");}],
  ["timing expires at the promised interval end",(h:ReturnType<typeof fixture>)=>{h.p.timings[0]!.freshnessExpiresAt=at("03:30");}],
  ["insufficient actual trip coverage",(h:ReturnType<typeof fixture>)=>{h.p.timings[0]!.reservationTo=at("03:01");}],
  ["unmeasured matrix duration",(h:ReturnType<typeof fixture>)=>{const cells=h.state.context.matrix_entries as RecordedMatrixSource["matrixEntries"];cells[0]!.result.result.measured=false;}],
] as const) test(`what_bug_this_catches: ${name} cannot provision qualifying facts`,async()=>{
  const h=fixture();change(h);h.repin();await assert.rejects(h.run(),StoredMatchingFactsUnavailable);
  assert.equal(h.state.afterWrite,false);
});

for (const [name,change] of [
  ["member pool",(h:ReturnType<typeof fixture>)=>{h.q.loginRole="seats_app";h.state.role="seats_app";}],
  ["worker pool",(h:ReturnType<typeof fixture>)=>{h.q.loginRole="seats_worker";h.state.role="seats_worker";}],
  ["owner role lost",(h:ReturnType<typeof fixture>)=>{h.state.superuser=false;}],
  ["other original backend",(h:ReturnType<typeof fixture>)=>{h.state.backendPid=11;}],
  ["other original transaction",(h:ReturnType<typeof fixture>)=>{h.state.transactionId="112";}],
  ["stale snapshot isolation",(h:ReturnType<typeof fixture>)=>{h.state.isolation="repeatable read";}],
  ["unaccepted packet bytes",(h:ReturnType<typeof fixture>)=>{h.p.operation.speakerFlag=true;}],
] as const) test(`what_bug_this_catches: ${name} is not replaced by a matching JSON qualification`,async()=>{
  const h=fixture();change(h);await assert.rejects(h.run(),StoredMatchingFactsUnavailable);assert.equal(h.state.afterWrite,false);
});

test("source23 captures original query and all packet bytes before its first await",async()=>{
  const h=fixture();let first=true;
  h.state.hook=sql=>{if(first&&sql.includes("identity")){first=false;h.p.operation.speakerFlag=true;h.q.acceptedPacketDigest="f".repeat(64);}};
  const result=await h.run();assert.notEqual(result.packetDigest,h.q.acceptedPacketDigest);
  assert.equal(h.calls.find(c=>c.sql.includes("insert-operation"))?.args[11],false);
});

test("what_bug_this_catches: autocommit changes xid after authority wait and writes nothing",async()=>{
  const h=fixture();h.state.hook=sql=>{if(sql.includes("matching23:authority"))h.state.transactionId="222";};
  await assert.rejects(h.run(),StoredMatchingFactsUnavailable);assert.equal(h.state.afterWrite,false);
});

test("what_bug_this_catches: final clock expiry after caused writes throws and requires owning rollback",async()=>{
  const h=fixture();h.state.hook=sql=>{if(sql.includes("matching23:advance"))h.state.now=at("05:00");};
  await assert.rejects(h.run(),StoredMatchingFactsUnavailable);assert.equal(h.state.afterWrite,true);assert.equal(h.state.afterAdvance,true);
});

test("what_bug_this_catches: postwrite party/config/source drift cannot return a source result",async()=>{
  const h=fixture();h.state.hook=sql=>{if(sql.includes("matching23:advance"))h.state.request.answers=[{value:"no"}];};
  await assert.rejects(h.run(),StoredMatchingFactsUnavailable);assert.equal(h.state.afterWrite,true);
});

test("replacement is exact object/version/revision scoped and preserves historical rows",async()=>{
  const h=fixture();h.p.source.revision=2;h.p.operation.replaces={sourceRef:"old-operation",revision:"1"};h.p.place.replaces={sourceRef:"old-place",revision:"1"};
  h.state.oldOperation=[{source_ref:"old-operation",revision:"1"}];h.state.oldPlace=[{source_ref:"old-place",revision:"1"}];h.repin();await h.run();
  const revocations=h.calls.filter(c=>c.sql.includes("matching23:revoke"));assert.equal(revocations.length,2);
  assert.match(revocations[0]!.sql,/request_id=\$5::uuid AND request_version=\$6/);
  assert.deepEqual(revocations[0]!.args.slice(1),[id(1),"old-operation","1",id(6),3]);
  assert.match(revocations[1]!.sql,/pickup_snapshot_id=\$5::uuid/);
  assert.ok(!h.calls.some(c=>/\bDELETE\b/.test(c.sql)));
});

test("one-off writes independent leg windows against the same preview and venue",async()=>{
  const h=fixture(true),r=await h.run();
  assert.deepEqual(r.timingFactIds,[id(11),id(14)]);
  assert.deepEqual(h.calls.filter(c=>c.sql.includes("matching23:event-edition")).map(c=>c.args[3]),[2,2,3]);
  assert.ok(h.calls.filter(c=>c.sql.includes("matching23:driver")).every(c=>c.sql.includes("AT TIME ZONE e.timezone") && c.args[5]===h.p.eventPreviewDigest));
});
test("stale revision before writes and changed preview after writes deny the packet",async()=>{
  const early=fixture(true);early.state.eventRevision++;
  await assert.rejects(early.run(),StoredMatchingFactsUnavailable);assert.equal(early.state.afterWrite,false);
  const late=fixture(true);late.state.hook=()=>{if(late.state.afterAdvance)late.state.eventDigest="b".repeat(64);};
  await assert.rejects(late.run(),StoredMatchingFactsUnavailable);assert.equal(late.state.afterAdvance,true);
});
test("two event legs cannot reserve the same vehicle during overlapping windows", async () => {
  const h = fixture(true);
  const first = h.p.timings[0]!;
  const second = h.p.timings[1]!;
  second.reservationFrom = first.reservationFrom;
  second.reservationTo = first.reservationTo;
  h.repin();
  await assert.rejects(h.run(), StoredMatchingFactsUnavailable);
  assert.equal(h.state.afterWrite, false);
});
