/** SQL statements run against scripted Tx only; real SQL/RLS/locks are NOTRUN. */
import {createRequire} from "node:module";
import {oneOffEventRoutes} from "../../../../apps/api/src/routes/calendar/events.ts";
import {EventInputError} from "./one-off-event.ts";
import assert from "node:assert/strict";import {test} from "node:test";
import type {Tx} from "@seats/db";
import {previewOneOffEvent,parseOneOffEventDraft,type OneOffEventDraft} from "./one-off-event.ts";
import {executeOneOffEventCommand,audienceEventDigest,canonicalEventStorage,type EventStoragePorts} from "./one-off-event-store.ts";
import {occurrenceClocks,type OccurrenceRecord} from "./store.ts";
import {scheduleClocks} from "./clocks.ts";
import {listCoordinatedEvents} from "./coordinated-occurrence.ts";
const now="2026-10-14T23:00:00.000Z",tenant="b5000000-0000-4000-8000-000000000001",actorId="b5000000-0000-4000-8000-000000000002",command="b5000000-0000-4000-8000-000000000003";
function draft():OneOffEventDraft{return{label:"Fictional Thursday gathering",localDate:"2026-10-15",startLocal:"18:00",timezone:"America/New_York",durationMinutes:60,
 destination:{label:"Fictional community hall",placeId:"hall-v1",revision:1},deadlines:{requestOpensAt:"2026-10-14T23:30:00.000Z",confirmationClosesAt:"2026-10-15T18:00:00.000Z",publishAt:"2026-10-15T19:00:00.000Z",requestClosesAt:"2026-10-15T20:00:00.000Z"},
 driverOfferWindow:{opensAt:"2026-10-14T23:30:00.000Z",closesAt:"2026-10-15T18:00:00.000Z"}};}
test("tomorrow Thursday has explicit timezone/destination and no retroactive Friday/Saturday jobs",()=>{
 const p=previewOneOffEvent(draft(),now);assert.equal(p.tuple.startsAt,"2026-10-15T22:00:00.000Z");assert.equal(p.tuple.kind,"one_off");
 assert.deepEqual(p.clocks.map(c=>c.id),["rider_ask","ordinary_close","publish","new_request_close","driver_ask","driver_offer_close"]);assert.ok(p.clocks.every(c=>c.at>=now));
 assert.equal(p.tuple.insertionWindow,null);assert.equal(p.timingPolicy,"explicit-event-deadlines-provisional");
});
test("missing timezone, past event, invalid date/time, bad deadline order and DST gaps/folds refuse",()=>{
 for(const modify of [(d:OneOffEventDraft)=>{d.timezone="";},(d:OneOffEventDraft)=>{d.localDate="2026-10-13";},
 (d:OneOffEventDraft)=>{d.localDate="2026-02-30";},(d:OneOffEventDraft)=>{d.deadlines.publishAt=d.deadlines.requestOpensAt;},
 (d:OneOffEventDraft)=>{d.localDate="2027-03-14";d.startLocal="02:30";},(d:OneOffEventDraft)=>{d.localDate="2026-11-01";d.startLocal="01:30";}]){
 const d=draft();modify(d);assert.throws(()=>previewOneOffEvent(d,now));}
});
test("destination revision and explicit timings are digest-bound, insertion is separate from intake",()=>{
 const a=previewOneOffEvent(draft(),now);const d=draft();d.destination.revision=2;d.insertionWindow={opensAt:"2026-10-15T19:30:00.000Z",closesAt:"2026-10-15T21:00:00.000Z"};
 const b=previewOneOffEvent(d,now);assert.notEqual(a.digest,b.digest);assert.notEqual(b.tuple.insertionWindow!.closesAt,b.tuple.requestClosesAt);
 d.insertionWindow.closesAt="2026-10-15T23:00:00.000Z";assert.throws(()=>previewOneOffEvent(d,now));
});
test("direct driver offer-close is explicit and never inferred from rider intake",()=>{
 const d=draft();assert.notEqual(d.driverOfferWindow.closesAt,d.deadlines.requestClosesAt);
 d.driverOfferWindow.closesAt=d.deadlines.requestClosesAt;assert.throws(()=>previewOneOffEvent(d,now));
 const missing=draft();delete (missing as Partial<OneOffEventDraft>).driverOfferWindow;assert.throws(()=>previewOneOffEvent(missing,now));
});
test("event parser rejects client authority and missing explicit deadline fields",()=>{
 assert.throws(()=>parseOneOffEventDraft({...draft(),actor:{kind:"leader"}}));
 const d=draft() as unknown as Record<string,unknown>;delete d.timezone;assert.throws(()=>parseOneOffEventDraft(d));
});
test("event-aware requester clocks retain absolute deadlines with no Sunday ladder",()=>{
 const event:OccurrenceRecord={occurrenceId:command,seriesId:command,localDate:{year:2026,month:10,day:15},start:{hour:18,minute:0},venue:"Hall",status:"scheduled",revision:1,inputVersion:1,progressVersion:0,freshAnswersFrom:null,timeZone:"America/New_York",kind:"one_off",eventDeadlines:draft().deadlines};
 const clocks=occurrenceClocks(event,new Date(now));assert.equal(clocks.find(c=>c.id==="resolve_cutoff")!.utc,draft().deadlines.publishAt);
 assert.ok(clocks.every(c=>c.kind==="event_absolute"));assert.ok(!clocks.some(c=>c.id==="driver_chase"));
 delete event.eventDeadlines;assert.throws(()=>occurrenceClocks(event,new Date(now)));
});
test("ordinary Sunday keeps its original Friday/Saturday ladder",()=>{
 const clocks=scheduleClocks({meeting:{year:2026,month:10,day:18,hour:11,minute:0},nowUtc:now});
 assert.equal(clocks.find(c=>c.id==="rider_ask")!.utc,"2026-10-17T13:00:00.000Z");
 assert.equal(clocks.find(c=>c.id==="resolve_cutoff")!.utc,"2026-10-18T12:30:00.000Z");
 assert.ok(clocks.some(c=>c.kind==="friday_saturday"));
});
test("event picker requires exact scope IDs and performs no SQL for an empty grant",async()=>{
 let calls=0;const tx:Tx={async query<T extends Record<string,unknown>>(sql:string,params:readonly unknown[]=[]){calls++;
   assert.match(sql,/o.occurrence_id=ANY\(\$5::uuid\[\]\)/);assert.match(sql,/current_setting\('seats.actor_id'/);
   assert.deepEqual(params,[tenant,actorId,"2026-10-15","2026-10-15",[command],null]);return[] as T[];}};
 assert.deepEqual(await listCoordinatedEvents(tx,tenant,actorId,"2026-10-15","2026-10-15",[]),[]);assert.equal(calls,0);
 assert.deepEqual(await listCoordinatedEvents(tx,tenant,actorId,"2026-10-15","2026-10-15",[command]),[]);assert.equal(calls,1);
});
function sqlFixture(){
 const actor={tenantId:tenant,actorId,capabilities:["member"]};let allowed=true;let revoke=false,authCalls=0;
 const writes:{sql:string;params:readonly unknown[]}[]=[],receipts=new Map<string,{payload_digest:string;result:Record<string,unknown>;committed_version:number}>();
 let current:{occurrence_id:string;revision:number;input_version:number;status:"scheduled"|"cancelled";draft:OneOffEventDraft;preview_digest:string}|null=null;
 const tx:Tx={async query<T extends Record<string,unknown>>(sql:string,params:readonly unknown[]=[]){
  let rows:unknown[]=[];
  if(sql.includes("SELECT true AS present"))rows=[{present:true}];
  else if(sql.includes("FROM command_receipt"))rows=receipts.has(String(params[2]))?[receipts.get(String(params[2]))!]:[];
  else if(sql.includes("FROM occurrence o"))rows=current?[current]:[];
  else if(sql.includes("INSERT")||sql.includes("UPDATE")){
   writes.push({sql,params});
   if(sql.includes("INSERT INTO occurrence"))current={occurrence_id:String(params[1]),revision:1,input_version:1,status:"scheduled",draft:draft(),preview_digest:""};
   if(sql.includes("INSERT INTO one_off_event(")){current!.draft=JSON.parse(String(params[7]));current!.preview_digest=String(params[8]);}
   if(sql.includes("UPDATE occurrence")){current!.revision++;current!.input_version++;current!.status=params[6] as "scheduled"|"cancelled";rows=[{revision:current!.revision}];}
   if(sql.includes("INSERT INTO command_receipt"))receipts.set(String(params[2]),{payload_digest:String(params[3]),result:JSON.parse(String(params[4])),committed_version:Number(params[5])});
  } else if(!sql.includes("pg_advisory_xact_lock"))throw Error("unexpected SQL");
  return rows as T[];
 }};
 const ports:EventStoragePorts={audience:{selection:async()=>"audience-v1",replace:async()=>true},invalidate:async()=>undefined,current:async()=>{authCalls++;return allowed&&!(revoke&&authCalls>1)?{tenantId:tenant,actorId,revision:"current-leader-v1"}:null;}};
 const clock={now:()=>new Date(now)},preview=previewOneOffEvent(draft(),now);
 const envelope={command_id:command,tenant_context:tenant,expected_version:0,payload:{action:"create",draft:draft(),previewDigest:audienceEventDigest(preview,[actorId],"audience-v1"),audiencePersonIds:[actorId]}};
 return{tx,actor,ports,clock,envelope,writes,current:()=>current,deny:()=>{allowed=false;},revoke:()=>{revoke=true;}};
}
test("event command writes real SQL shape/history/outbox/receipt and retries one server occurrence",async()=>{
 const f=sqlFixture();const a=await executeOneOffEventCommand(f.tx,f.actor,f.envelope,f.clock,f.ports);assert.equal(a.family,"committed");assert.ok(a.occurrenceId);
 const count=f.writes.length;const b=await executeOneOffEventCommand(f.tx,f.actor,f.envelope,f.clock,f.ports);assert.equal(b.family,"already_applied");assert.equal(b.occurrenceId,a.occurrenceId);assert.equal(f.writes.length,count);
 const reordered={...f.envelope,payload:{previewDigest:f.envelope.payload.previewDigest,draft:f.envelope.payload.draft,action:"create",audiencePersonIds:f.envelope.payload.audiencePersonIds}};
 assert.equal((await executeOneOffEventCommand(f.tx,f.actor,reordered,f.clock,f.ports)).family,"already_applied","JSON key order is not a new command intent");assert.equal(f.writes.length,count);
 assert.ok(f.writes.some(w=>w.sql.includes("one_off_event_revision")));assert.ok(f.writes.some(w=>w.sql.includes("domain_outbox")));assert.equal(f.current()!.draft.localDate,"2026-10-15");
});
test("current leader denial and revocation before effects have no writes",async()=>{
 for(const revoked of [false,true]){const f=sqlFixture();revoked?f.revoke():f.deny();assert.equal((await executeOneOffEventCommand(f.tx,f.actor,f.envelope,f.clock,f.ports)).family,"forbidden");assert.deepEqual(f.writes,[]);}
});
test("stale preview and malformed command refuse before any event effect",async()=>{
 const f=sqlFixture();f.envelope.payload.draft.destination.revision=2;assert.equal((await executeOneOffEventCommand(f.tx,f.actor,f.envelope,f.clock,f.ports)).family,"version_conflict");
 assert.ok(f.writes.every(w=>w.sql.includes("command_receipt")),"only definite refusal receipt, no event mutation");
 const count=f.writes.length;assert.equal((await executeOneOffEventCommand(f.tx,f.actor,f.envelope,f.clock,f.ports)).family,"version_conflict");assert.equal(f.writes.length,count);
 await assert.rejects(executeOneOffEventCommand(f.tx,f.actor,{...f.envelope,payload:{action:"create",actorId}},f.clock,f.ports));assert.equal(f.writes.length,count);
});
test("event revision then cancellation advances guarded versions without altering other Sundays",async()=>{
 const f=sqlFixture();const created=await executeOneOffEventCommand(f.tx,f.actor,f.envelope,f.clock,f.ports);const d=draft();d.startLocal="19:00";d.destination.revision=2;
 const revised=await executeOneOffEventCommand(f.tx,f.actor,{...f.envelope,command_id:"b5000000-0000-4000-8000-000000000004",expected_version:1,payload:{action:"revise",occurrenceId:created.occurrenceId,draft:d,previewDigest:audienceEventDigest(previewOneOffEvent(d,now),[actorId],"audience-v1"),audiencePersonIds:[actorId]}},f.clock,f.ports);
 assert.equal(revised.committedVersion,2);assert.equal(revised.inputVersion,2);
 const cancelled=await executeOneOffEventCommand(f.tx,f.actor,{...f.envelope,command_id:"b5000000-0000-4000-8000-000000000005",expected_version:2,payload:{action:"cancel",occurrenceId:created.occurrenceId}},f.clock,f.ports);
 assert.equal(cancelled.committedVersion,3);assert.equal(f.current()!.status,"cancelled");
 for(const w of f.writes.filter(w=>w.sql.includes("UPDATE occurrence"))){assert.match(w.sql,/tenant_id=\$1::uuid AND occurrence_id=\$2::uuid/);assert.match(w.sql,/kind='one_off'/);}
});

test("current audience denial or foreign selection never reaches event writes",async()=>{
 for(const selection of[null,""]){const f=sqlFixture();f.ports.audience.selection=async()=>selection;assert.equal((await executeOneOffEventCommand(f.tx,f.actor,f.envelope,f.clock,f.ports)).family,"forbidden");assert.equal(f.writes.length,0);}
});
test("audience partial failure throws after staged effects so outer transaction can roll back",async()=>{
 const f=sqlFixture();f.ports.audience.replace=async()=>false;
 const outer=async()=>{try{return await executeOneOffEventCommand(f.tx,f.actor,f.envelope,f.clock,f.ports);}catch(e){assert.ok(f.writes.some(w=>w.sql.includes("INSERT INTO occurrence")),"negative actually crosses effect boundary");f.writes.length=0;throw e;}};
 await assert.rejects(outer(),/audience requires transaction rollback/);assert.deepEqual(f.writes,[],"scripted outer rollback, not actual PG proof");
});
test("authority loss after receipt persistence throws rather than committing effects",async()=>{
 const f=sqlFixture();let reads=0;f.ports.current=async()=>++reads<=2?{tenantId:tenant,actorId,revision:"v1"}:null;
 await assert.rejects(executeOneOffEventCommand(f.tx,f.actor,f.envelope,f.clock,f.ports),/authority changed/);assert.ok(f.writes.some(w=>w.sql.includes("command_receipt")));
});
test("audience revision change at final awaited boundary requires rollback",async()=>{
 const f=sqlFixture();let reads=0;f.ports.audience.selection=async()=>++reads===1?"audience-v1":"audience-v2";
 await assert.rejects(executeOneOffEventCommand(f.tx,f.actor,f.envelope,f.clock,f.ports),/audience changed/);
});
test("revise and cancel replace audience and invalidate the exact old occurrence revision",async()=>{
 const f=sqlFixture(),order:string[]=[],replacements:readonly string[][]=[];const invalidated:unknown[]=[];
 f.ports.audience.replace=async(_tx,_actor,_id,ids)=>{order.push("audience");(replacements as string[][]).push([...ids]);return true;};f.ports.invalidate=async(_tx,_actor,input)=>{order.push("invalidate");invalidated.push(input);};
 const created=await executeOneOffEventCommand(f.tx,f.actor,f.envelope,f.clock,f.ports);
 const cancel=await executeOneOffEventCommand(f.tx,f.actor,{...f.envelope,command_id:"b5000000-0000-4000-8000-000000000007",expected_version:1,payload:{action:"cancel",occurrenceId:created.occurrenceId}},f.clock,f.ports);
 assert.equal(cancel.family,"committed");assert.deepEqual(replacements,[[actorId],[]]);assert.deepEqual(order,["audience","audience","invalidate"]);assert.deepEqual(invalidated,[{occurrenceId:created.occurrenceId,previousRevision:1,revision:2,inputVersion:2,action:"cancel"}]);
});
test("canonical authority runs before command/occurrence locks and missing invalidator fails closed",async()=>{
 const f=sqlFixture();let synchronized=false;const original=f.tx.query.bind(f.tx);f.tx.query=async(sql,params)=>{if(sql.includes("pg_advisory_xact_lock")||sql.includes("FOR UPDATE"))assert.ok(synchronized);return original(sql,params);};f.ports.current=async()=>{synchronized=true;return{tenantId:tenant,actorId,revision:"v1"};};assert.equal((await executeOneOffEventCommand(f.tx,f.actor,f.envelope,f.clock,f.ports)).family,"committed");
 assert.throws(()=>canonicalEventStorage({userId:actorId,sessionId:command},{} as never,undefined as never),/dependencies required/);
});
test("canonical audience adapter uses only exact approved accounts and partial revokes fail",async()=>{
 const calls:string[]=[];const tx:Tx={async query<T extends Record<string,unknown>>(sql:string){calls.push(sql);return(sql.includes("FROM occurrence_member_grant")?[{person_id:actorId}]:[{person_id:actorId,membership_revision:"2",profile_revision:1}])as unknown as T[];}};
 let granted=0;const ports=canonicalEventStorage({userId:actorId,sessionId:command},{authorizeCurrentPurpose:async()=>({ok:true,actor:{tenantId:tenant,actorId,capabilities:["member","super-leader"]},grant:{authorityRevision:"current"}}),grantOccurrenceAudience:async()=>{granted++;return true;},revokeOccurrenceAudience:async()=>0},async()=>undefined);
 assert.ok(await ports.audience.selection(tx,{tenantId:tenant,actorId,capabilities:[]},[actorId]));assert.equal(await ports.audience.selection(tx,{tenantId:tenant,actorId,capabilities:[]},[command]),null);assert.match(calls[0]!,/account_state='claimed'/);
 assert.equal(await ports.audience.replace(tx,{tenantId:tenant,actorId,capabilities:[]},command,[]),false);assert.equal(granted,0);
});

test("explicit deadline crossed during final async work aborts event effects",async()=>{
 const f=sqlFixture();let time=now;f.clock.now=()=>new Date(time);f.ports.audience.replace=async()=>{time="2026-10-15T00:00:00.000Z";return true;};
 await assert.rejects(executeOneOffEventCommand(f.tx,f.actor,f.envelope,f.clock,f.ports),/deadline moved; transaction rollback/);assert.ok(f.writes.some(w=>w.sql.includes("command_receipt")));
});
test("changed audience facts make the earlier preview stale before event effects",async()=>{
 const f=sqlFixture();f.ports.audience.selection=async()=>"audience-revision-2";assert.equal((await executeOneOffEventCommand(f.tx,f.actor,f.envelope,f.clock,f.ports)).family,"version_conflict");assert.ok(f.writes.every(w=>w.sql.includes("command_receipt")));
});

for(const failed of[false,true])test(`actual Fastify injection ${failed?"rolls back a post-effect input error":"commits positive event"} with scripted DB`,async()=>{
 const require=createRequire(new URL("../../../../apps/api/package.json",import.meta.url));const app=require("fastify")();const f=sqlFixture(),boundaries:string[]=[];
 const pool={connect:async()=>({query:async(sql:string,params:readonly unknown[]=[])=>{
  if(["BEGIN","COMMIT","ROLLBACK"].includes(sql)){boundaries.push(sql);if(sql==="ROLLBACK")f.writes.length=0;return{rows:[]};}
  if(sql.includes("seats_set_context"))return{rows:[]};return{rows:await f.tx.query(sql,params)};
 },release:()=>undefined})};
 if(failed)f.ports.audience.replace=async()=>{throw new EventInputError("internal post-effect failure must not be mapped to a committed refusal");};
 await oneOffEventRoutes(app,{pool:pool as never,clock:f.clock,publicOrigin:"https://seats.invalid",auth:{hasCredentials:()=>true,authenticate:async()=>f.actor,csrfValid:async()=>true},leader:async()=>f.ports,audience:async()=>({status:"denied"}),reader:{current:async()=>[]}});
 try{const response=await app.inject({method:"POST",url:"/v1/calendar/events",headers:{origin:"https://seats.invalid","x-seats-ward":tenant,"x-seats-csrf":"synthetic"},payload:f.envelope});
  assert.equal(response.statusCode,failed?500:201);assert.deepEqual(boundaries,failed?["BEGIN","ROLLBACK"]:["BEGIN","COMMIT"]);if(failed){assert.deepEqual(f.writes,[]);assert.equal(response.json().family,"temporarily_unavailable");}else assert.equal(response.json().family,"committed");
 }finally{await app.close();}
});

test("audience lookup in a foreign ward returns 403 before resolving any people", async () => {
 const require = createRequire(new URL("../../../../apps/api/package.json", import.meta.url));
 const app = require("fastify")();
 const fixture = sqlFixture(), boundaries: string[] = [], authenticatedWards: string[] = [];
 const foreign = "c5000000-0000-4000-8000-000000000001", origin = "https://seats.invalid";
 const pool = {connect: async () => ({
   query: async (sql: string) => { boundaries.push(sql); return {rows: []}; }, release() {},
 })};
 let resolutions = 0;
 try {
   await oneOffEventRoutes(app, {pool: pool as never, clock: fixture.clock, publicOrigin: origin,
     auth: {hasCredentials: () => true, csrfValid: async () => true,
       authenticate: async (_request, _tx, _clock, ward) => {
         authenticatedWards.push(ward); return ward === tenant ? fixture.actor : null;
       }},
     leader: async () => fixture.ports, reader: {current: async () => []},
     audience: async () => { resolutions++; return {status:"denied"}; }});
   const response = await app.inject({method:"POST",url:"/v1/calendar/events/audience",
     headers: {origin,"x-seats-ward":foreign,"x-seats-csrf":"synthetic"},
     payload: {command_id:command, tenant_context:foreign, expected_version:0, payload:{personIds:[actorId]}}});
   assert.deepEqual(authenticatedWards,[foreign]);
   assert.equal(response.statusCode,403);
   assert.deepEqual(response.json(),{family:"forbidden"});
   assert.equal(resolutions,0);
   assert.deepEqual(boundaries,["BEGIN","COMMIT"]);
 } finally { await app.close(); }
});
