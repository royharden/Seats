import assert from "node:assert/strict";
import test from "node:test";
import { createDriverAckController, type DriverAckState } from "./ack-controller.ts";
import { createDriverAckSource, type AckLoad, type AckWrite, type AckSelection, type DriverAckSource } from "./ack-source.ts";
import type { DriverPlanState } from "./current-plan-source.ts";

const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const key: AckSelection = { occurrenceId: id(1), assignmentId: id(2), direction: "outbound" };
const back: AckSelection = { ...key, assignmentId: id(6), direction: "return" };
function ready(selected = key, acknowledged = false): AckLoad {
  return { kind: "ready", view: { ...selected, acknowledged,
    acknowledgedAt: acknowledged ? "2026-11-08T12:00:00Z" : null,
    context: { tenantId: id(3), occurrenceId: selected.occurrenceId, tenantVersion: 19,
      occurrenceRevision: 4, inputVersion: 7, planRevision: 1 } } };
}
function plan(keys = [key]): DriverPlanState {
  return { kind: "ready", view: { occurrenceId: id(1), plan: { kind: "published", planId: id(4), planRevision: "1", inputVersion: "7",
    legs: keys.map(k => ({ assignmentId: k.assignmentId, direction: k.direction, planRevision: "1", ackStatus: "not_acknowledged" })) } } };
}
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function fixture(extra: Partial<DriverAckSource> = {}) {
  let notified = 0, writes = 0, retries = 0, clears = 0;
  const states: DriverAckState[] = [];
  const source: DriverAckSource = {
    load: async selected => ready(selected), clear() { clears++; }, hasUncertainIntent: () => false,
    acknowledge: async () => { writes++; return { kind: "acknowledged", alreadyAcknowledged: false, replay: false }; },
    retry: async () => { retries++; return { kind: "unavailable" }; }, ...extra,
  };
  const controller = createDriverAckController(source, s => states.push(s), () => { notified++; });
  return { source, controller, states, last: () => states.at(-1)!,
    counts: () => ({ notified, writes, retries, clears }) };
}

test("rejected read exits loading and a later explicit refresh recovers without acknowledging", async () => {
  let fail = true;
  const f = fixture({ load: async s => { if (fail) throw Error("read rejected"); return ready(s); } });
  await f.controller.planChanged(plan());
  assert.equal(f.last().kind, "unavailable"); assert.equal(f.last().legs[0]?.result.kind, "unavailable");
  fail = false; await f.controller.refresh(); assert.equal(f.last().kind, "ready");
  assert.deepEqual(f.counts(), { notified: 0, writes: 0, retries: 0, clears: 0 });
});
test("one rejected leg preserves its valid independent sibling and only that sibling can acknowledge", async () => {
  const f = fixture({ load: async s => { if (s.direction === "outbound") throw Error("one leg"); return ready(s); } });
  await f.controller.planChanged(plan([key, back]));
  assert.equal(f.last().kind, "ready"); assert.deepEqual(f.last().legs.map(l => l.result.kind), ["unavailable", "ready"]);
  await f.controller.acknowledge(key); assert.equal(f.counts().writes, 0);
  await f.controller.acknowledge(back); assert.equal(f.counts().writes, 1); assert.equal(f.counts().notified, 1);
});
test("a denied leg clears both legs and source authority even if its sibling rejects", async () => {
  const f = fixture({ load: async s => { if (s.direction === "outbound") throw Error("read"); return { kind: "denied" }; } });
  await f.controller.planChanged(plan([key, back]));
  assert.deepEqual(f.last(), { kind: "denied", legs: [], command: "idle" }); assert.equal(f.counts().clears, 1);
});
for (const uncertain of [false, true]) for (const operation of ["acknowledge", "retry"] as const) {
  test(`${operation} rejection recovers pending, source uncertainty=${uncertain}`, async () => {
    const f = fixture({ hasUncertainIntent: () => false, [operation]: async () => { throw Error("write rejected"); } });
    await f.controller.planChanged(plan());
    // At invocation the source owns the possibly-sent exact intent, not the controller.
    f.source.hasUncertainIntent = () => uncertain;
    if (operation === "acknowledge") {
      // Intent appears only after action admission, as in the real source.
      f.source.hasUncertainIntent = () => false;
      f.source.acknowledge = async () => { f.source.hasUncertainIntent = () => uncertain; throw Error("write rejected"); };
      await f.controller.acknowledge(key);
    } else await f.controller.retry();
    assert.equal(f.last().command, uncertain ? "uncertain" : "unavailable");
    assert.notEqual(f.last().kind, "loading"); assert.equal(f.counts().notified, 0);
  });
}
for (const action of ["clear", "dispose", "denied"] as const) for (const reject of [false, true]) {
  test(`late read ${reject ? "rejection" : "success"} cannot cross ${action}`, async () => {
    const read = deferred<AckLoad>(), f = fixture({ load: () => read.promise });
    const pending = f.controller.planChanged(plan());
    if (action === "denied") await f.controller.planChanged({ kind: "denied" });
    else f.controller[action]();
    const count = f.states.length;
    if (reject) read.reject(Error("late")); else read.resolve(ready());
    await pending; assert.equal(f.states.length, count); assert.equal(f.counts().notified, 0);
  });
}
test("older rejected read cannot overwrite a newer successful read", async () => {
  const read = deferred<AckLoad>(); let n = 0;
  const f = fixture({ load: async s => ++n === 1 ? read.promise : ready(s, true) });
  const older = f.controller.planChanged(plan()); await f.controller.refresh();
  const current = f.last(); read.reject(Error("stale")); await older;
  assert.strictEqual(f.last(), current); assert.equal(f.counts().notified, 0);
});
for (const action of ["clear", "dispose", "denied"] as const) for (const reject of [false, true]) {
  test(`late write ${reject ? "rejection" : "success"} cannot cross ${action}`, async () => {
    const write = deferred<AckWrite>(), f = fixture({ acknowledge: () => write.promise });
    await f.controller.planChanged(plan()); const pending = f.controller.acknowledge(key);
    if (action === "denied") await f.controller.planChanged({ kind: "denied" }); else f.controller[action]();
    const count = f.states.length;
    if (reject) write.reject(Error("late")); else write.resolve({ kind: "acknowledged", alreadyAcknowledged: false, replay: false });
    await pending; assert.equal(f.states.length, count); assert.equal(f.counts().notified, 0);
  });
}
for (const outcome of ["uncertain", "acknowledged", "rejected"] as const) for (const rejectRead of [false, true]) {
  test(`read started during write is fenced after ${outcome}, stale read rejects=${rejectRead}`, async () => {
    const read = deferred<AckLoad>(), write = deferred<AckWrite>(); let n = 0, uncertain = false;
    const f = fixture({ load: async s => ++n === 2 ? read.promise : ready(s),
      acknowledge: () => write.promise, hasUncertainIntent: () => uncertain });
    await f.controller.planChanged(plan()); const pendingWrite = f.controller.acknowledge(key);
    const during = f.controller.refresh();
    if (outcome === "rejected") write.reject(Error("settlement"));
    else { uncertain = outcome === "uncertain"; write.resolve(outcome === "uncertain" ? { kind: "uncertain" }
      : { kind: "acknowledged", alreadyAcknowledged: false, replay: false }); }
    await pendingWrite; const settled = f.last();
    if (rejectRead) read.reject(Error("stale read")); else read.resolve(ready(back));
    await during; assert.strictEqual(f.last(), settled);
    assert.equal(f.counts().notified, outcome === "acknowledged" ? 1 : 0);
    // A later intentional refresh is allowed; it must preserve source-owned uncertainty.
    await f.controller.refresh(); assert.equal(f.last().command, outcome === "uncertain" ? "uncertain" : outcome === "rejected" ? "unavailable" : "acknowledged");
  });
}
test("read started before retry cannot settle while that retry is pending", async () => {
  const read = deferred<AckLoad>(), write = deferred<AckWrite>(); let n = 0;
  const f = fixture({ load: async s => ++n === 2 ? read.promise : ready(s), retry: () => write.promise });
  await f.controller.planChanged(plan());
  const stale = f.controller.refresh(); const writing = f.controller.retry();
  const pending = f.last(); read.resolve(ready()); await stale; assert.strictEqual(f.last(), pending);
  write.resolve({ kind: "uncertain" }); await writing; assert.equal(f.last().command, "uncertain");
});
test("normal two-leg reads and already-acknowledged view do not imply a new acknowledgment", async () => {
  const f = fixture({ load: async s => ready(s, s.direction === "outbound") });
  await f.controller.planChanged(plan([key, back])); await f.controller.acknowledge(key);
  assert.equal(f.counts().writes, 0); assert.equal(f.counts().notified, 0);
  await f.controller.acknowledge(back); assert.equal(f.counts().notified, 1);
});
test("real source preserves a lost command across refreshed metadata and explicit exact-body retry", async () => {
  let generation = "one", commands = 0, notified = 0;
  const sent: string[] = [], states: DriverAckState[] = [];
  const actualSource = createDriverAckSource({ currentWard: () => id(3), currentSessionGeneration: () => generation,
    lifecycleSignal: new AbortController().signal, csrf: async () => "csrf", newCommandId: () => { commands++; return id(5); },
    fetcher: async (_url, init) => {
      if (init?.method !== "POST") { const r = ready(); assert.equal(r.kind, "ready"); if (r.kind !== "ready") throw Error();
        const { occurrenceId: _, ...body } = r.view; return Response.json(body); }
      sent.push(String(init.body)); if (sent.length <= 2) throw Error("lost response after send");
      return Response.json({ code: "acknowledged", family: "acknowledged", commandId: id(5), assignmentId: key.assignmentId,
        direction: key.direction, committedVersion: 20, acknowledgedAt: "2026-11-08T12:00:00Z", alreadyAcknowledged: false, replay: true });
    } });
  // An adapter may reject after the real source retained its possibly-sent command.
  // The controller must consult that source and keep exact retry custody.
  const source: DriverAckSource = { ...actualSource,
    acknowledge: async view => { const r = await actualSource.acknowledge(view); if (r.kind === "uncertain") throw Error("adapter rejected"); return r; },
    retry: async () => { const r = await actualSource.retry(); if (r.kind === "uncertain") throw Error("retry adapter rejected"); return r; },
  };
  const c = createDriverAckController(source, s => states.push(s), () => { notified++; });
  await c.planChanged(plan()); assert.equal(sent.length, 0); assert.equal(notified, 0);
  await c.acknowledge(key); assert.equal(states.at(-1)?.command, "uncertain"); assert.equal(notified, 0);
  await c.planChanged(plan()); await c.acknowledge(key); assert.equal(sent.length, 1); assert.equal(commands, 1);
  await c.retry(); assert.equal(sent.length, 2); assert.equal(states.at(-1)?.command, "uncertain"); assert.equal(notified, 0);
  await c.refresh(); await c.acknowledge(key); assert.equal(sent.length, 2);
  await c.retry(); assert.equal(sent.length, 3); assert.equal(sent[0], sent[1]); assert.equal(sent[0], sent[2]);
  assert.equal(commands, 1); assert.equal(notified, 1);
  generation = "two"; await c.acknowledge(key); assert.equal(notified, 1); assert.equal(states.at(-1)?.kind, "denied");
});
