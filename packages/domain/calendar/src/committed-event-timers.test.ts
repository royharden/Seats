import assert from "node:assert/strict";
import { test } from "node:test";
import type { Tx } from "@seats/db";
import { consumeEventTimerChange, consumeDueEventTimer, type EventTimer, type EventTimerChange } from "./committed-event-timers.ts";
import { previewOneOffEvent } from "./one-off-event.ts";
import { scheduleClocks } from "./clocks.ts";

const created = "2026-11-21T21:00:00.000Z";
const draft = {label:"Community concert",localDate:"2026-11-22",startLocal:"14:00",timezone:"America/New_York",
  durationMinutes:90,destination:{label:"Hall",placeId:"hall",revision:1},
  deadlines:{requestOpensAt:"2026-11-21T21:15:00.000Z",confirmationClosesAt:"2026-11-22T15:15:00.000Z",
    publishAt:"2026-11-22T16:00:00.000Z",requestClosesAt:"2026-11-22T17:00:00.000Z"},
  driverOfferWindow:{opensAt:"2026-11-21T21:30:00.000Z",closesAt:"2026-11-22T15:00:00.000Z"}};
const preview = previewOneOffEvent(draft,created);
const source = {tenantId:"ward",outboxId:"create"};
function row(revision: number, cancelled = false) {
  return {occurrence_id:"concert",current_revision:revision,revision,current_status:cancelled?"cancelled":"scheduled",
    status:cancelled?"cancelled":"scheduled",intent:cancelled?"calendar.event_cancel":revision===1?"calendar.event_create":"calendar.event_revise",
    payload:{invalidatePreviousRevision:revision===1?null:revision-1,...(cancelled?{}:{schedule:preview.tuple})},
    draft:preview.draft,preview_digest:preview.digest,recorded_at:new Date(created),receipt_tuple:cancelled?null:preview.tuple};
}
function fixture() {
  const state = { now:created, rows:new Map([["create",row(1)]]) };
  const tx: Tx = { async query<T>(sql: string, params?: readonly unknown[]) {
    if(sql === "SELECT clock_timestamp() AS now") return [{now:new Date(state.now)}] as T[];
    assert.match(sql,/JOIN command_receipt/); assert.match(sql,/FOR SHARE OF o/);
    const stored = state.rows.get(String(params?.[1]));
    return (params?.[0]===source.tenantId && stored ? [stored] : []) as T[];
  }};
  const jobs = new Map<string,EventTimer>(), reservations = new Set<string>();
  const key = (t:EventTimer)=>JSON.stringify([t.tenantId,t.occurrenceId,t.revision,t.clockId]);
  async function reconcile(actual:Tx, change:EventTimerChange) {
    assert.equal(actual,tx);
    for(const [k,t] of jobs) if(t.revision<change.revision || change.cancelled) jobs.delete(k);
    for(const timer of change.timers) {
      const prev=jobs.get(key(timer)); if(prev)assert.deepEqual(timer,prev); else jobs.set(key(timer),timer);
    }
  }
  async function reserve(actual:Tx,t:EventTimer) {
    assert.equal(actual,tx); if(reservations.has(key(t)))return "already_reserved" as const;
    reservations.add(key(t));return "reserved" as const;
  }
  return {state,tx,jobs,reservations,reconcile,reserve};
}
test("previewed Saturday timer becomes due once for Sunday's one-off event",async()=>{
  const f=fixture();
  for(let i=0;i<2;i++)await consumeEventTimerChange(f.tx,source,f.reconcile);
  assert.deepEqual([...f.jobs.values()].map(t=>[t.clockId,t.dueAt]),preview.clocks.map(c=>[c.id,c.at]));
  const ask=[...f.jobs.values()].find(t=>t.clockId==="rider_ask")!;
  assert.equal(await consumeDueEventTimer(f.tx,ask,f.reserve),"early");
  f.state.now=ask.dueAt;
  assert.equal(await consumeDueEventTimer(f.tx,ask,f.reserve),"reserved");
  assert.equal(await consumeDueEventTimer(f.tx,ask,f.reserve),"already_reserved");
  assert.equal(f.reservations.size,1);
  f.state.now=preview.tuple.startsAt;
  assert.equal(await consumeDueEventTimer(f.tx,ask,f.reserve),"expired");
});
test("late processing schedules only future clocks; the ordinary Sunday retains its Friday ladder",async()=>{
  const f=fixture();f.state.now="2026-11-21T22:00:00.000Z";
  await consumeEventTimerChange(f.tx,source,f.reconcile);
  assert.equal(f.jobs.size,4);assert.ok([...f.jobs.values()].every(t=>t.dueAt>f.state.now));
  const ordinary=scheduleClocks({meeting:{year:2026,month:11,day:22,hour:10,minute:0},nowUtc:created});
  const friday=ordinary.find(c=>c.id==="driver_ask")!;
  assert.deepEqual([friday.local.day,friday.local.hour],[20,18]);
});
test("revision and cancellation supersede pending work; delayed old source cannot recreate it",async()=>{
  const f=fixture();await consumeEventTimerChange(f.tx,source,f.reconcile);
  const old=[...f.jobs.values()][0]!;
  f.state.rows.get("create")!.current_revision=2; f.state.rows.set("revise",row(2));
  await consumeEventTimerChange(f.tx,{...source,outboxId:"revise"},f.reconcile);
  assert.ok([...f.jobs.values()].every(t=>t.revision===2&&t.outboxId==="revise"));
  assert.equal(await consumeDueEventTimer(f.tx,old,f.reserve),"superseded");
  f.state.rows.get("revise")!.current_revision=3;f.state.rows.set("cancel",row(3,true));
  await consumeEventTimerChange(f.tx,{...source,outboxId:"cancel"},f.reconcile);
  assert.equal(await consumeEventTimerChange(f.tx,source,f.reconcile),"superseded");
  assert.equal(f.jobs.size,0);assert.equal(f.reservations.size,0);
});
test("mismatched preview, foreign source and forged timer do not produce work",async()=>{
  const f=fixture();await assert.rejects(consumeEventTimerChange(f.tx,{...source,tenantId:"other"},f.reconcile));
  await consumeEventTimerChange(f.tx,source,f.reconcile);
  const timer=[...f.jobs.values()][0]!;
  await assert.rejects(consumeDueEventTimer(f.tx,{...timer,dueAt:created},f.reserve));
  f.state.rows.get("create")!.preview_digest="incorrect";
  await assert.rejects(consumeEventTimerChange(f.tx,source,f.reconcile));
  assert.equal(f.reservations.size,0);
});
