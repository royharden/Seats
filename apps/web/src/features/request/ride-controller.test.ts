import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequesterRideController, type RequesterRideState } from "./ride-controller.ts";
import type { RequestStatusState } from "./request-status.tsx";
const ready: RequestStatusState = { kind: "ready", view: { requestId: "self", version: 1, inputVersion: "1",
  occurrence: { occurrenceId: "sunday", localDate: "2026-10-11", start: "11:00", venue: "Synthetic hall", status: "scheduled", revision: 1, changedSinceRequest: false },
  riders: [], pickup: { addressLine: "Fictional private pickup" }, legs: [] } };
test("saved request opens fresh current status and refresh hides previous private view while pending", async () => {
  const seen: RequesterRideState[] = []; let calls = 0;
  const controller = createRequesterRideController({ load: async id => { calls++; assert.equal(id, "self"); return ready; } }, state => seen.push(state));
  await controller.open("self"); assert.deepEqual(seen.map(s => s.kind), ["loading", "ready"]);
  const refreshing = controller.refresh(); assert.equal(controller.state.kind, "loading");
  await refreshing; assert.equal(calls, 2); assert.equal(controller.state.kind, "ready");
});
test("logout/ward change clearing cannot be undone by late private status or refresh", async () => {
  let resolve!: (value: RequestStatusState) => void; const seen: RequesterRideState[] = [];
  const controller = createRequesterRideController({ load: () => new Promise(r => { resolve = r; }) }, state => seen.push(state));
  const loading = controller.open("self"); controller.clear(); resolve(ready); await loading; await controller.refresh();
  assert.equal(controller.state.kind, "denied"); assert.deepEqual(seen.map(s => s.kind), ["loading", "denied"]);
  assert.doesNotMatch(JSON.stringify(controller.state), /private pickup/);
});
test("starting over shows the empty form, forgets the old request and beats a late status answer", async () => {
  let resolve!: (value: RequestStatusState) => void; const seen: RequesterRideState[] = []; let calls = 0;
  const controller = createRequesterRideController({ load: () => { calls++; return new Promise(r => { resolve = r; }); } }, state => seen.push(state));
  const loading = controller.open("self"); controller.startOver(); resolve(ready); await loading;
  assert.equal(controller.state.kind, "entry"); assert.deepEqual(seen.map(s => s.kind), ["loading", "entry"]);
  await controller.refresh(); assert.equal(calls, 1, "refresh has no request to reopen");
  controller.dispose(); controller.startOver(); assert.equal(controller.state.kind, "denied");
});
test("newer request wins over an earlier delayed status response", async () => {
  let resolve!: (value: RequestStatusState) => void;
  const controller = createRequesterRideController({ load: id => id === "old" ? new Promise(r => { resolve = r; }) : Promise.resolve({ kind: "denied" }) }, () => {});
  const old = controller.open("old"); await controller.open("new"); resolve(ready); await old;
  assert.equal(controller.state.kind, "denied");
});
test("disposal and network failure never preserve a passing private view", async () => {
  const seen: RequesterRideState[] = [];
  const controller = createRequesterRideController({ load: async () => { throw Error("offline"); } }, state => seen.push(state));
  await controller.open("self"); assert.equal(controller.state.kind, "unavailable");
  controller.dispose(); await controller.open("self"); assert.equal(controller.state.kind, "denied");
  assert.deepEqual(seen.map(s => s.kind), ["loading", "unavailable"]);
});
