import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createDriverAckController, DriverAcknowledgment, type DriverAckState } from "./ack.tsx";
import { createDriverAckSource } from "./ack-source.ts";
import type { DriverPlanState } from "./current-plan-source.ts";
const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const key = { occurrenceId: id(1), assignmentId: id(2), direction: "outbound" as const };
const body = { assignmentId: id(2), direction: "outbound", acknowledged: false, acknowledgedAt: null,
  context: { tenantId: id(3), occurrenceId: id(1), tenantVersion: 19, occurrenceRevision: 4, inputVersion: 7, planRevision: 1 } };
const plan: DriverPlanState = { kind: "ready", view: { occurrenceId: id(1), plan: { kind: "published", planId: id(4), planRevision: "1", inputVersion: "7",
  legs: [{ assignmentId: id(2), direction: "outbound", planRevision: "1", ackStatus: "not_acknowledged" }] } } };
const render = (state: DriverAckState) => renderToStaticMarkup(createElement(DriverAcknowledgment, { state, acknowledge() {}, retry() {}, reload() {} }));
test("ACK controller reads real endpoint and never invokes a command merely because plan was viewed", async () => {
  let posts = 0, notified = 0; const states: DriverAckState[] = [];
  const source = createDriverAckSource({ currentWard: () => id(3), currentSessionGeneration: () => "one", lifecycleSignal: new AbortController().signal,
    csrf: async () => "csrf", newCommandId: () => id(5), fetcher: async (_url, init) => {
      if (init?.method !== "POST") return Response.json(body); posts++;
      return Response.json({ code: "acknowledged", family: "acknowledged", commandId: id(5), assignmentId: id(2), direction: "outbound", acknowledgedAt: "2026-10-18T12:00:00Z",
        committedVersion: 20, replay: false, alreadyAcknowledged: false }); } });
  const controller = createDriverAckController(source, state => states.push(state), () => { notified++; });
  await controller.planChanged(plan); assert.equal(posts, 0); assert.equal(states.at(-1)?.kind, "ready");
  assert.match(render(states.at(-1)!), /Acknowledge this outbound plan/);
  await controller.acknowledge(key); assert.equal(posts, 1); assert.equal(notified, 1); controller.dispose();
});
test("cleared controller never resurrects late ACK view", async () => {
  let finish!: (response: Response) => void; const states: DriverAckState[] = [];
  const source = createDriverAckSource({ currentWard: () => id(3), currentSessionGeneration: () => "one", lifecycleSignal: new AbortController().signal,
    csrf: async () => "csrf", fetcher: async () => new Promise<Response>(resolve => { finish = resolve; }) });
  const controller = createDriverAckController(source, state => states.push(state), () => {});
  const pending = controller.planChanged(plan); controller.clear(); finish(Response.json(body)); await pending;
  assert.deepEqual(states.at(-1), { kind: "denied", legs: [], command: "idle" }); controller.dispose();
});
test("unknown ACK view offers exact retry and never presents receipt as progress, delivery or completion", () => {
  const html = render({ kind: "unavailable", legs: [], command: "uncertain" }); assert.match(html, /Retry the same acknowledgment/);
  assert.match(html, /could not confirm the outcome/); assert.match(html, /Viewing the plan, receiving a text and reporting progress do not acknowledge it/);
  assert.doesNotMatch(html, /Acknowledge this outbound plan|10000000|Acknowledgment recorded/);
});
