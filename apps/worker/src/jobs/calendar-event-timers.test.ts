import assert from "node:assert/strict";
import {test} from "node:test";
import type { Tx } from "@seats/db";
import { previewOneOffEvent } from "../../../../packages/domain/calendar/src/one-off-event.ts";
import { runCalendarEventTimerJob, type CalendarTimerWorker, type CalendarTimerOrigin } from "./calendar-event-timers.ts";

const id = (n:number) => "84301418-733d-4834-97c8-" + String(n).padStart(12,"0");
const created="2026-11-21T21:00:00.000Z", ask="2026-11-21T21:15:00.000Z";
const preview=previewOneOffEvent({label:"Concert",localDate:"2026-11-22",startLocal:"14:00",timezone:"America/New_York",
  durationMinutes:90,destination:{label:"Hall",placeId:"hall",revision:1},
  deadlines:{requestOpensAt:ask,confirmationClosesAt:"2026-11-22T15:15:00.000Z",publishAt:"2026-11-22T16:00:00.000Z",requestClosesAt:"2026-11-22T17:00:00.000Z"},
  driverOfferWindow:{opensAt:"2026-11-21T21:30:00.000Z",closesAt:"2026-11-22T15:00:00.000Z"}},created);
function fixture() {
  const tenantId=id(1),occurrenceId=id(2),outboxId=id(3);
  const origin:CalendarTimerOrigin={jobId:outboxId,tenantId,topic:"calendar.event_create",outboxId,sourceTopic:"calendar.event_create",
    occurrenceId,revision:1,timer:null,authorityRevision:"grant-1"};
  const state={now:created,currentRevision:1, checks:0, revokeAt:Infinity,sourceMatches:true,commitError:false,
    malformed:false, keys:new Map<string,string>(),log:[] as string[], written:[] as unknown[][]};
  let active: Tx | undefined;
  const runtime:CalendarTimerWorker={
    async transaction(work) {
      const staged=new Map(state.keys);
      const tx:Tx={async query<T>(sql:string,params:readonly unknown[]=[]){
        let rows:unknown[];
        if(sql.includes("AS matches")) {
          assert.deepEqual(params,[tenantId,outboxId,origin.sourceTopic,occurrenceId,String(origin.revision)]);
          rows=state.sourceMatches?[{matches:true}]:[];
        } else if(sql.includes("JOIN command_receipt")) {
          assert.deepEqual(params,[tenantId,outboxId]);
          const cancelled=origin.sourceTopic==="calendar.event_cancel";
          rows=[{occurrence_id:occurrenceId,current_revision:state.currentRevision,current_status:cancelled?"cancelled":"scheduled",
            revision:origin.revision,status:cancelled?"cancelled":"scheduled",intent:origin.sourceTopic,
            payload:{invalidatePreviousRevision:origin.revision===1?null:origin.revision-1,...(cancelled?{}:{schedule:preview.tuple})},
            draft:preview.draft,preview_digest:preview.digest,recorded_at:new Date(created),receipt_tuple:cancelled?null:preview.tuple}];
        } else if(sql.includes("clock_timestamp()")) rows=[{now:new Date(state.now)}];
        else if(sql.includes("seats_event_timer_reconcile")) {
          assert.deepEqual(params,[tenantId,outboxId,occurrenceId,origin.revision]);state.written.push([...params]);
          for(const c of preview.clocks) if(origin.sourceTopic!=="calendar.event_cancel" && c.at>state.now && !staged.has(c.id)) staged.set(c.id,"pending");
          rows=state.malformed?[]:[{reconciled:true}];
        } else if(sql.includes("seats_event_timer_reserve")) {
          assert.deepEqual(params,[tenantId,outboxId,occurrenceId,1,"rider_ask",ask,preview.tuple.startsAt]);
          state.written.push([...params]);const previous=staged.get("rider_ask");assert.ok(previous);
          staged.set("rider_ask","reserved");rows=[{outcome:state.malformed?"failed":previous==="reserved"?"already_reserved":"reserved"}];
        } else throw Error("unexpected SQL");
        return rows as T[];
      }};
      active=tx;state.log.push("begin");
      try {
        const result=await work(tx);
        if(state.commitError)throw Error("commit outcome unavailable");
        state.keys=staged;state.log.push("commit");return result;
      } catch(error){state.log.push("rollback");throw error;} finally {active=undefined;}
    },
    async currentOrigin(tx) {assert.equal(tx,active);return ++state.checks>=state.revokeAt?null:origin;},
    async acknowledge(delivery) {assert.equal(active,undefined);assert.equal(delivery.jobId,origin.jobId);state.log.push("ack");},
  };
  function run(){return runCalendarEventTimerJob(runtime,{jobId:origin.jobId,topic:origin.topic,tenantId});}
  function due(){origin.jobId=id(4);origin.topic="calendar.timer_due";origin.timer={
    tenantId,occurrenceId,outboxId,revision:1,clockId:"rider_ask",dueAt:ask,expiresAt:preview.tuple.startsAt};}
  return {origin,state,run,due};
}

test("authorized creation, late replay and exact due reservation acknowledge only after commit",async()=>{
  const f=fixture();assert.equal(await f.run(),"reconciled");assert.equal(f.state.keys.size,6);
  f.state.now=ask;assert.equal(await f.run(),"reconciled");assert.equal(f.state.keys.get("rider_ask"),"pending");
  f.due();assert.equal(await f.run(),"reserved");assert.equal(await f.run(),"already_reserved");
  assert.deepEqual(f.state.log,Array(4).fill(["begin","commit","ack"]).flat());
});
test("a late first change does not create missed clocks",async()=>{
  const f=fixture();f.state.now="2026-11-21T22:00:00.000Z";await f.run();assert.equal(f.state.keys.size,4);
});
test("revise and cancel bind the exact topic and current revision",async()=>{
  for(const topic of ["calendar.event_revise","calendar.event_cancel"] as const){
    const f=fixture();f.origin.sourceTopic=f.origin.topic=topic;f.state.currentRevision=f.origin.revision=2;
    assert.equal(await f.run(),"reconciled");assert.equal(f.state.written.length,1);
  }
});
test("authorized superseded source completes without mutation; early due work stays unacknowledged",async()=>{
  const f=fixture();f.state.currentRevision=2;assert.equal(await f.run(),"superseded");assert.equal(f.state.written.length,0);
  const early=fixture();early.due();await assert.rejects(early.run(),/not yet due/);assert.deepEqual(early.state.log,["begin","rollback"]);
});
test("foreign, missing, wrong-topic and revoked origins fail closed",async()=>{
  for(const configure of [
    (f:ReturnType<typeof fixture>)=>{f.origin.tenantId=id(9);},
    (f:ReturnType<typeof fixture>)=>{f.state.sourceMatches=false;},
    (f:ReturnType<typeof fixture>)=>{f.origin.sourceTopic="calendar.event_cancel";},
    (f:ReturnType<typeof fixture>)=>{f.state.revokeAt=1;},
    (f:ReturnType<typeof fixture>)=>{f.state.revokeAt=2;},
    (f:ReturnType<typeof fixture>)=>{f.state.revokeAt=3;},
    (f:ReturnType<typeof fixture>)=>{f.due();f.origin.timer!.occurrenceId=id(9);},
  ]) {
    const f=fixture();configure(f);await assert.rejects(f.run());assert.equal(f.state.keys.size,0);
    assert.deepEqual(f.state.log,["begin","rollback"]);
  }
});
test("malformed RPC results and an unconfirmed commit never acknowledge",async()=>{
  for(const due of [false,true]){
    const f=fixture();if(due){await f.run();f.due();f.state.now=ask;}
    f.state.log=[];f.state.malformed=true;await assert.rejects(f.run());assert.deepEqual(f.state.log,["begin","rollback"]);
    assert.notEqual(f.state.keys.get("rider_ask"),"reserved");
  }
  const f=fixture();f.state.commitError=true;await assert.rejects(f.run());assert.deepEqual(f.state.log,["begin","rollback"]);
});
