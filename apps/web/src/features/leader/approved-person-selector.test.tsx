import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ApprovedPersonSelector, createApprovedPersonSelection, useApprovedPersonSelection, type SelectionContext } from "./approved-person-selector.tsx";

const a = "00000000-0000-4000-8000-000000000001", b = "00000000-0000-4000-8000-000000000002";
const context = (key = "session-1"): SelectionContext => ({ key, access: "allowed", candidatePersonIds: [a, b] });
const ready = (revision = "stored-1") => ({ status: "ready" as const, value: { revision, people: [{ personId: a, label: "Synthetic Ana" }, { personId: b, label: "Synthetic Ben" }] } });
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const html = (controller: ReturnType<typeof createApprovedPersonSelection>, disabled = false) => renderToStaticMarkup(h(ApprovedPersonSelector, { snapshot: controller.getSnapshot(), disabled, choose: controller.choose }));

test("explicit approved choices start unselected and selection does not mutate server response", async () => {
  const response = ready(); const controller = createApprovedPersonSelection({ load: async ids => { assert.deepEqual(ids, [a, b]); return response; } });
  controller.synchronize(context()); await tick();
  assert.equal(controller.getSnapshot().status, "ready"); assert.deepEqual(controller.getSnapshot().personIds, []);
  controller.choose(a, true); controller.choose("foreign", true);
  assert.deepEqual(controller.getSnapshot().personIds, [a]); assert.equal(response.value.people.length, 2);
  controller.choose(a, false); assert.deepEqual(controller.getSnapshot().personIds, []);
});
test("authority loss aborts pending read, clears names and selections, rejects late ready", async () => {
  let finish!: (value: ReturnType<typeof ready>) => void; let signal!: AbortSignal;
  const controller = createApprovedPersonSelection({ load: (_ids, s) => { signal = s; return new Promise(resolve => { finish = resolve; }); } });
  controller.synchronize(context()); controller.synchronize({ ...context(), access: "denied" });
  assert.equal(signal.aborted, true); finish(ready()); await tick();
  assert.equal(controller.getSnapshot().status, "denied"); assert.deepEqual(controller.getSnapshot().personIds, []);
  assert.doesNotMatch(html(controller), /Synthetic|checkbox/);
});
test("session generation change discards earlier results without disclosing old names", async () => {
  const pending: ((value: ReturnType<typeof ready>) => void)[] = [];
  const controller = createApprovedPersonSelection({ load: () => new Promise(resolve => pending.push(resolve)) });
  controller.synchronize(context()); controller.synchronize(context("session-2"));
  pending[0]!(ready("old")); await tick(); assert.equal(controller.getSnapshot().status, "loading");
  pending[1]!(ready("new")); await tick(); assert.equal(controller.getSnapshot().revision, "new");
  controller.choose(a, true); controller.invalidate();
  assert.deepEqual(controller.getSnapshot().people, []); assert.deepEqual(controller.getSnapshot().personIds, []);
});
test("reauthorization errors and stale replies erase an already selected private choice", async () => {
  for (const status of ["denied", "error", "stale"] as const) {
    let first = true; const controller = createApprovedPersonSelection({ load: async () => { if (first) { first = false; return ready(); } return { status }; } });
    controller.synchronize(context()); await tick(); controller.choose(a, true); assert.match(html(controller), /Synthetic Ana/);
    await controller.reload(); assert.deepEqual(controller.getSnapshot().personIds, []); assert.deepEqual(controller.getSnapshot().people, []);
    assert.doesNotMatch(html(controller), /Synthetic|checkbox/); assert.equal(controller.getSnapshot().stale, status === "stale");
  }
});
test("invalid, duplicate, missing or foreign returned choices never become selectable", async () => {
  for (const value of [
    { revision: "", people: ready().value.people },
    { revision: "r", people: [{ personId: a, label: "Synthetic" }] },
    { revision: "r", people: [{ personId: a, label: "A" }, { personId: a, label: "B" }] },
    { revision: "r", people: [{ personId: a, label: "A" }, { personId: "foreign", label: "PRIVATE" }] },
  ]) {
    const controller = createApprovedPersonSelection({ load: async () => ({ status: "ready", value }) });
    controller.synchronize(context()); await tick(); assert.equal(controller.getSnapshot().status, "error"); assert.doesNotMatch(html(controller), /PRIVATE|checkbox/);
  }
});
test("render escapes labels, disables choices and distinguishes empty from selected", async () => {
  const controller = createApprovedPersonSelection({ load: async () => ({ status: "ready", value: { revision: "r", people: [{ personId: a, label: "<img onerror=private>" }] } }) });
  controller.synchronize({ ...context(), candidatePersonIds: [a] }); await tick();
  assert.match(html(controller, true), /fieldset disabled=""/); assert.match(html(controller), /&lt;img/); assert.doesNotMatch(html(controller), /<img/);
  assert.match(html(controller), /0 selected/);
  const empty = createApprovedPersonSelection({ load: async () => ({ status: "ready", value: { revision: "empty", people: [] } }) });
  empty.synchronize({ ...context(), candidatePersonIds: [] }); await tick(); assert.match(html(empty), /No approved choices/);
});
test("reload removes selected IDs when candidate membership revision changes", async () => {
  let revision = "first"; const controller = createApprovedPersonSelection({ load: async () => ready(revision) });
  controller.synchronize(context()); await tick(); controller.choose(a, true); revision = "changed";
  await controller.reload(); assert.equal(controller.getSnapshot().revision, "changed"); assert.deepEqual(controller.getSnapshot().personIds, []);
});
test("mutable caller context and transport response cannot silently change selected identity", async () => {
  const ids = [a, b], response = ready(); const controller = createApprovedPersonSelection({ load: async () => response });
  controller.synchronize({ ...context(), candidatePersonIds: ids }); ids[0] = b; await tick();
  response.value.people[0]!.label = "changed"; assert.equal(controller.getSnapshot().people[0]!.label, "Synthetic Ana");
  assert.equal(controller.matches(context()), true);
});
test("host hook hides previously loaded private choices on first render of revoked context", async () => {
  const controller = createApprovedPersonSelection({ load: async () => ready() });
  controller.synchronize(context()); await tick(); controller.choose(a, true);
  function Host() {
    const port = useApprovedPersonSelection(controller, { ...context(), access: "denied" });
    assert.equal(port.status, "denied"); assert.deepEqual(port.personIds, []); assert.equal(port.revision, "");
    return port.render(false);
  }
  assert.doesNotMatch(renderToStaticMarkup(h(Host)), /Synthetic|checkbox/);
});

const batchIds = (count: number) => Array.from({ length: count }, (_, index) => `00000000-0000-4000-8000-${(index + 10).toString(16).padStart(12, "0")}`);
test("batch maximum200 controller loads choices without automatic selection", async () => {
  const ids = batchIds(200); let loads = 0;
  const controller = createApprovedPersonSelection({ load: async given => {
    loads++; assert.deepEqual(given, ids); return { status: "ready", value: { revision: "batch-200", people: ids.map(personId => ({ personId, label: "Synthetic member" })) } };
  } });
  controller.synchronize({ ...context(), candidatePersonIds: ids }); await tick();
  assert.equal(loads, 1); assert.equal(controller.getSnapshot().people.length, 200); assert.deepEqual(controller.getSnapshot().personIds, []);
});
test("batch maximum+1 rejects raw201 before controller copy/sort/source and clears old private choices", async () => {
  let loads = 0;
  const controller = createApprovedPersonSelection({ load: async () => { loads++; return ready(); } });
  controller.synchronize(context()); await tick(); controller.choose(a, true);
  for (const original of [batchIds(201), Array<string>(201).fill(a)]) {
    const ids = new Proxy(original, { get(target, key, receiver) {
      if (["some", "map", "sort", Symbol.iterator].includes(key)) throw Error("oversized list must not be copied or sorted");
      return Reflect.get(target, key, receiver);
    } });
    const oversized = { ...context(), candidatePersonIds: ids };
    assert.doesNotThrow(() => controller.synchronize(oversized)); assert.equal(controller.matches(oversized), false);
  }
  await tick(); assert.equal(loads, 1); assert.equal(controller.getSnapshot().status, "error");
  assert.deepEqual(controller.getSnapshot().people, []); assert.deepEqual(controller.getSnapshot().personIds, []);
});
test("batch oversized201 response is rejected before copying/traversing returned private choices", async () => {
  const people = new Proxy(batchIds(201).map(personId => ({ personId, label: "PRIVATE" })), { get(target, key, receiver) {
    if (["some", "map", Symbol.iterator].includes(key)) throw Error("oversized response must not be traversed");
    return Reflect.get(target, key, receiver);
  } });
  const controller = createApprovedPersonSelection({ load: async () => ({ status: "ready", value: { revision: "bad-batch", people } }) });
  controller.synchronize({ ...context(), candidatePersonIds: batchIds(200) }); await tick();
  assert.equal(controller.getSnapshot().status, "error"); assert.deepEqual(controller.getSnapshot().people, []);
});
test("batch oversized hook context is rejected before context-key sort or private render", async () => {
  const ids = new Proxy(batchIds(201), { get(target, key, receiver) {
    if (key === Symbol.iterator || key === "sort") throw Error("oversized hook must not copy/sort");
    return Reflect.get(target, key, receiver);
  } });
  let loads = 0; const controller = createApprovedPersonSelection({ load: async () => { loads++; return ready(); } });
  controller.synchronize(context()); await tick();
  function Host() {
    const port = useApprovedPersonSelection(controller, { ...context(), candidatePersonIds: ids });
    assert.equal(port.status, "error"); assert.deepEqual(port.personIds, []); return port.render(false);
  }
  assert.doesNotMatch(renderToStaticMarkup(h(Host)), /Synthetic|checkbox/); assert.equal(loads, 1);
});
