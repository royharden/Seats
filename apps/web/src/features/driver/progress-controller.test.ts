import assert from "node:assert/strict";
import test from "node:test";
import { createDriverProgressController, type ProgressPanelState } from "./progress-controller.ts";
import { createDriverProgressSource } from "./progress-source.ts";
import type { DriverProgressSource, DriverProgressView, ProgressLoad, ProgressWrite, ProgressSelection } from "./progress-source.ts";
import type { DriverPlanState } from "./current-plan-source.ts";
const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const plan: DriverPlanState = { kind: "ready", view: { occurrenceId: id(1), plan: { kind: "published", planId: id(9), planRevision: "1", inputVersion: "7", legs: [
  { assignmentId: id(2), direction: "outbound", planRevision: "1", ackStatus: "not_acknowledged" },
  { assignmentId: id(3), direction: "return", planRevision: "1", ackStatus: "not_acknowledged" },
] } } };
const body = (assignment: string, direction: string) => ({ assignmentId: assignment, direction, progressVersion: 2,
  context: { tenantId: id(8), occurrenceId: id(1), tenantVersion: 19, occurrenceRevision: 4, inputVersion: 7, planRevision: 1, stopPositions: [0, 1] },
  people: [{ personId: id(4), latest: "unknown", eventId: null }], location: null, events: [], qualification: "unqualified", qualifiedBounds: null });
function fixture(fetcher: typeof fetch) {
  const changes: ProgressPanelState[] = [], lifecycle = new AbortController();
  const source = createDriverProgressSource({ currentWard: () => id(8), currentSessionGeneration: () => "one", lifecycleSignal: lifecycle.signal,
    csrf: async () => "csrf", newCommandId: () => id(5), fetcher });
  const controller = createDriverProgressController(source, state => changes.push(state));
  return { changes, source, controller, lifecycle, latest: () => changes.at(-1)! };
}
const response = (url: RequestInfo | URL) => {
  const path = String(url); return Response.json(body(path.includes(id(2)) ? id(2) : id(3), path.includes("direction=return") ? "return" : "outbound"));
};
test("plan grants selectors only; both independent legs require actual current reads", async () => {
  const requested: string[] = []; const f = fixture(async url => { requested.push(String(url)); return response(url); });
  await f.controller.planChanged(plan); assert.equal(requested.length, 2); assert.equal(f.latest().kind, "ready");
  assert.deepEqual(f.latest().legs.map(l => l.selected.direction), ["outbound", "return"]);
  assert.deepEqual(f.changes[0]?.legs, []); f.controller.dispose();
});
test("shared occurrence mutation refreshes both legs; it never turns travel into acknowledgement", async () => {
  let reads = 0, writes = 0; const f = fixture(async (url, init) => {
    if (init?.method !== "POST") { reads++; return response(url); } writes++;
    return Response.json({ code: "recorded", family: "recorded", commandId: id(5), assignmentId: id(2), direction: "outbound", progressVersion: 3,
      replay: false, requiresRemainingRouteRecheck: true });
  });
  await f.controller.planChanged(plan); const first = f.latest().legs[0]!;
  await f.controller.record(first.selected, { kind: "arrived", stopPosition: 0 });
  assert.equal(writes, 1); assert.equal(reads, 4); assert.equal(f.latest().command, "recorded");
  assert.ok(f.changes.some(s => s.kind === "unavailable" && s.legs.length === 0)); f.controller.dispose();
});
test("uncertainty wipes prior view, allows only same-command retry and survives read refresh", async () => {
  let posts = 0; const f = fixture(async (url, init) => { if (init?.method !== "POST") return response(url); posts++; throw Error("lost reply"); });
  await f.controller.planChanged(plan); const key = f.latest().legs[0]!.selected;
  await f.controller.record(key, { kind: "arrived", stopPosition: 0 }); assert.equal(f.latest().command, "uncertain"); assert.deepEqual(f.latest().legs, []);
  await f.controller.refresh(); await f.controller.record(key, { kind: "arrived", stopPosition: 1 }); assert.equal(posts, 1);
  await f.controller.retry(); assert.equal(posts, 2); assert.equal(f.latest().command, "uncertain"); f.controller.dispose();
});
test("authority clearing/disposal prevent late private reads and in-flight POST result resurrection", async () => {
  for (const operation of ["read", "write"] as const) {
    let finish!: (response: Response) => void;
    const f = fixture(async (url, init) => {
      if (operation === "write" && init?.method !== "POST") return response(url);
      return new Promise<Response>(resolve => { finish = resolve; });
    });
    if (operation === "read") {
      const p = f.controller.planChanged({ ...plan, view: { occurrenceId: id(1), plan: { kind: "published", planId: id(9), planRevision: "1", inputVersion: "7", legs: [
        { assignmentId: id(2), direction: "outbound", planRevision: "1", ackStatus: "not_acknowledged" },
      ] } } } as DriverPlanState);
      f.controller.clear(); finish(Response.json(body(id(2), "outbound"))); await p;
    } else {
      await f.controller.planChanged(plan); const key = f.latest().legs[0]!.selected;
      const p = f.controller.record(key, { kind: "arrived", stopPosition: 0 });
      await Promise.resolve(); f.controller.clear(); finish(Response.json({ code: "recorded", family: "recorded", commandId: id(5), assignmentId: id(2), direction: "outbound", progressVersion: 3, replay: false, requiresRemainingRouteRecheck: true })); await p;
    }
    assert.equal(f.latest().kind, "denied"); assert.deepEqual(f.latest().legs, []); f.controller.dispose();
  }
});
test("one unavailable leg does not invent data for it or erase a separately valid leg", async () => {
  const f = fixture(async url => String(url).includes(id(3)) ? Response.json({}, { status: 503 }) : response(url));
  await f.controller.planChanged(plan); assert.equal(f.latest().legs[0]?.result.kind, "ready"); assert.equal(f.latest().legs[1]?.result.kind, "unavailable"); f.controller.dispose();
});

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function controlled() {
  let uncertain = false, clears = 0, reads = 0, writes = 0, retries = 0;
  const changes: ProgressPanelState[] = [];
  const loadQueue: (ProgressLoad | Promise<ProgressLoad>)[] = [], writeQueue: (ProgressWrite | Promise<ProgressWrite>)[] = [];
  const source: DriverProgressSource = {
    clear() { clears++; uncertain = false; }, hasUncertainIntent: () => uncertain,
    async load(selected) {
      reads++; return await (loadQueue.shift() ?? { kind: "ready", view: {
        ...selected, ...body(selected.assignmentId, selected.direction), notHere: [],
      } as DriverProgressView });
    },
    async record() { writes++; const result = await (writeQueue.shift() ?? { kind: "recorded", replay: false }); uncertain = result.kind === "uncertain"; return result; },
    async retry() { retries++; const result = await (writeQueue.shift() ?? { kind: "recorded", replay: true }); uncertain = result.kind === "uncertain"; return result; },
  };
  const controller = createDriverProgressController(source, s => changes.push(s));
  return { controller, source, changes, loadQueue, writeQueue, setUncertain: (value: boolean) => { uncertain = value; },
    latest: () => changes.at(-1)!, counts: () => ({ clears, reads, writes, retries }) };
}
const outbound: ProgressSelection = { occurrenceId: id(1), assignmentId: id(2), direction: "outbound" };

// Bug regression: one rejected read previously rejected planChanged and stranded the entire panel loading.
for (const failedIndex of [0, 1]) test(`rejected leg ${failedIndex} keeps the other leg usable and refresh can recover`, async () => {
  const f = controlled(), read = deferred<ProgressLoad>();
  if (failedIndex === 1) f.loadQueue.push({ kind: "ready", view: { ...outbound, ...body(id(2), "outbound"), notHere: [] } as DriverProgressView });
  f.loadQueue.push(read.promise);
  const work = f.controller.planChanged(plan); read.reject(Error("private rejected read")); await work;
  assert.equal(f.latest().kind, "ready"); assert.equal(f.latest().legs[failedIndex]?.result.kind, "unavailable");
  const healthyIndex = 1 - failedIndex;
  {
    assert.equal(f.latest().legs[healthyIndex]?.result.kind, "ready");
    await f.controller.record(f.latest().legs[healthyIndex]!.selected, { kind: "arrived", stopPosition: 0 });
    assert.equal(f.counts().writes, 1);
  }
  await f.controller.refresh(); assert.ok(f.latest().legs.every(l => l.result.kind === "ready"));
});

test("both rejected reads finish without details; a denied sibling still clears authority", async () => {
  const f = controlled(), a = deferred<ProgressLoad>(), b = deferred<ProgressLoad>();
  f.loadQueue.push(a.promise, b.promise); const work = f.controller.planChanged(plan);
  a.reject(Error("one")); b.reject(Error("two")); await work;
  assert.notEqual(f.latest().kind, "loading"); assert.ok(f.latest().legs.every(l => l.result.kind === "unavailable"));
  const c = deferred<ProgressLoad>(); f.loadQueue.push(c.promise, { kind: "denied" }); const refresh = f.controller.refresh();
  c.reject(Error("read failed")); await refresh; assert.deepEqual(f.latest(), { kind: "denied", legs: [], command: "idle" });
});

for (const boundary of ["new plan", "clear", "dispose"] as const) test(`late read rejection cannot publish after ${boundary}`, async () => {
  const f = controlled(), read = deferred<ProgressLoad>(); f.loadQueue.push(read.promise);
  const work = f.controller.planChanged(plan);
  if (boundary === "new plan") await f.controller.planChanged({ kind: "unavailable" });
  else if (boundary === "clear") f.controller.clear(); else f.controller.dispose();
  const snapshot = f.latest(), count = f.changes.length; read.reject(Error("old private failure")); await work;
  assert.equal(f.latest(), snapshot); assert.equal(f.changes.length, count);
});

// Bug regression: a rejected record/retry previously stranded command=pending.
test("rejected nonuncertain record recovers with reads only, not a replacement send", async () => {
  const f = controlled(); await f.controller.planChanged(plan);
  const write = deferred<ProgressWrite>(); f.writeQueue.push(write.promise);
  const work = f.controller.record(outbound, { kind: "arrived", stopPosition: 0 });
  write.reject(Error("pre-send failure")); await work;
  assert.equal(f.latest().command, "unavailable"); assert.equal(f.latest().kind, "ready");
  assert.deepEqual(f.counts(), { clears: 0, reads: 4, writes: 1, retries: 0 });
});

for (const operation of ["record", "retry"] as const) test(`rejected ${operation} preserves source intent and requires an explicit exact retry`, async () => {
  const f = controlled(); await f.controller.planChanged(plan);
  if (operation === "retry") { f.writeQueue.push({ kind: "uncertain" }); await f.controller.record(outbound, { kind: "arrived", stopPosition: 0 }); }
  const write = deferred<ProgressWrite>(); f.writeQueue.push(write.promise);
  const work = operation === "record" ? f.controller.record(outbound, { kind: "arrived", stopPosition: 0 }) : f.controller.retry();
  f.setUncertain(true); await f.controller.retry(); // A duplicate in-flight attempt must not send.
  write.reject(Error("uncertain failure")); await work;
  assert.deepEqual(f.latest(), { kind: "unavailable", legs: [], command: "uncertain" });
  await f.controller.refresh(); await f.controller.record({ ...outbound, assignmentId: id(3), direction: "return" }, { kind: "departed", stopPosition: 1 });
  assert.equal(f.counts().writes, 1); assert.equal(f.counts().clears, 0);
  assert.equal(f.counts().retries, operation === "retry" ? 1 : 0);
  await f.controller.retry(); assert.equal(f.latest().command, "recorded");
});

for (const boundary of ["clear", "dispose"] as const) for (const operation of ["record", "retry"] as const) {
  test(`late rejected ${operation} cannot publish after ${boundary}`, async () => {
    const f = controlled(); await f.controller.planChanged(plan);
    if (operation === "retry") { f.writeQueue.push({ kind: "uncertain" }); await f.controller.record(outbound, { kind: "arrived", stopPosition: 0 }); }
    const write = deferred<ProgressWrite>(); f.writeQueue.push(write.promise);
    const work = operation === "record" ? f.controller.record(outbound, { kind: "arrived", stopPosition: 0 }) : f.controller.retry();
    if (boundary === "clear") f.controller.clear(); else f.controller.dispose();
    const snapshot = f.latest(), count = f.changes.length; write.reject(Error("late write")); await work;
    assert.equal(f.latest(), snapshot); assert.equal(f.changes.length, count);
  });
}

test("a read started before a rejected uncertain retry cannot restore old progress", async () => {
  const f = controlled(); await f.controller.planChanged(plan);
  f.writeQueue.push({ kind: "uncertain" }); await f.controller.record(outbound, { kind: "arrived", stopPosition: 0 });
  const read = deferred<ProgressLoad>(); f.loadQueue.push(read.promise); const refresh = f.controller.refresh();
  const write = deferred<ProgressWrite>(); f.writeQueue.push(write.promise); const retry = f.controller.retry();
  write.reject(Error("retry failed")); await retry;
  read.resolve({ kind: "unavailable" }); await refresh;
  assert.deepEqual(f.latest(), { kind: "unavailable", legs: [], command: "uncertain" });
});

test("actual source retains the exact report body across rejected adapter retry and explicit retry", async () => {
  const sent: { url: string; body: string }[] = [];
  const f = fixture(async (url, init) => {
    if (init?.method !== "POST") return response(url);
    sent.push({ url: String(url), body: String(init.body) });
    if (sent.length === 1) throw Error("lost reply");
    return Response.json({ code: "recorded", family: "recorded", commandId: id(5), assignmentId: id(2), direction: "outbound",
      progressVersion: 3, replay: true, requiresRemainingRouteRecheck: true });
  });
  await f.controller.planChanged(plan); await f.controller.record(outbound, { kind: "arrived", stopPosition: 0 });
  const originalRetry = f.source.retry; f.source.retry = async () => { throw Error("adapter rejected before retry"); };
  await f.controller.retry(); assert.equal(f.latest().command, "uncertain"); assert.equal(sent.length, 1);
  await f.controller.refresh(); await f.controller.record({ ...outbound, assignmentId: id(3), direction: "return" }, { kind: "departed", stopPosition: 1 });
  assert.equal(sent.length, 1); f.source.retry = originalRetry; await f.controller.retry();
  assert.equal(sent.length, 2); assert.deepEqual(sent[1], sent[0]); assert.equal(f.latest().command, "recorded"); f.controller.dispose();
});

// RV04 F1: reads started DURING a pending write must also be fenced when it settles.
for (const readVia of ["refresh", "planChanged"] as const) for (const rejected of [false, true]) {
  test(`${readVia} during ${rejected ? "rejected" : "uncertain"} actual-source record cannot restore pre-mutation progress`, async () => {
    const post = deferred<Response>(), read = deferred<void>(); let readingDuringWrite = false, posts = 0;
    const f = fixture(async (url, init) => {
      if (init?.method === "POST") {
        posts++; if (posts === 1) return post.promise;
        return Response.json({ code: "recorded", family: "recorded", commandId: id(5), assignmentId: id(2), direction: "outbound",
          progressVersion: 3, replay: true, requiresRemainingRouteRecheck: true });
      }
      if (readingDuringWrite) await read.promise;
      return response(url);
    });
    const record = f.source.record;
    if (rejected) f.source.record = async (v, a) => { await record(v, a); throw Error("adapter rejected after unknown send"); };
    await f.controller.planChanged(plan);
    const write = f.controller.record(outbound, { kind: "arrived", stopPosition: 0 }); await Promise.resolve();
    readingDuringWrite = true;
    const refresh = readVia === "refresh" ? f.controller.refresh() : f.controller.planChanged(plan);
    post.reject(Error("lost reply")); await write;
    assert.equal(f.source.hasUncertainIntent(), true);
    const settled = f.latest(), changes = f.changes.length;
    assert.deepEqual(settled, { kind: "unavailable", legs: [], command: "uncertain" });
    read.resolve(); await refresh;
    assert.equal(f.latest(), settled); assert.equal(f.changes.length, changes);
    readingDuringWrite = false; await f.controller.refresh();
    assert.equal(f.latest().kind, "ready"); assert.equal(f.latest().command, "uncertain");
    await f.controller.record({ ...outbound, assignmentId: id(3), direction: "return" }, { kind: "departed", stopPosition: 1 });
    assert.equal(posts, 1); await f.controller.retry(); assert.equal(posts, 2); assert.equal(f.latest().command, "recorded");
    f.controller.dispose();
  });
}
