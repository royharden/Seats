import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createPlaceCheckController, type PlaceCheckState } from "./place-check-controller.ts";
import { createPlaceCheckSource, type PlaceTarget } from "./place-check-source.ts";
import { PlaceCheckView } from "./place-check.tsx";

const WARD = "11111111-1111-4111-8111-111111111111", REQUEST = "22222222-2222-4222-8222-222222222222", PLACE = "33333333-3333-4333-8333-333333333333";
const TYPED = "48 Willow Bend Lane (fictional)";
// Like the driver's own-offer view: the screen does not hold the saved text; the own read supplies it.
const target: PlaceTarget = { ownerKind: "driver_start", refId: REQUEST };
const ATTRIBUTION = "Fictional recorded fixture";

function harness(own: { status: number; place?: unknown } = { status: 200, place: null }) {
  const calls: { url: string; body: Record<string, unknown> }[] = [], reads: string[] = [];
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    if ((init?.method ?? "GET") === "GET") {
      reads.push(String(url));
      return new Response(JSON.stringify(own.status === 200 ? { value: { typed_text: TYPED, place: own.place } } : { family: "not_found" }), { status: own.status });
    }
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    const value = String(url) === "/v1/places/candidates"
      ? { place_id: PLACE, revision: 1, status: "candidates", label: null, attribution: ATTRIBUTION, candidates: [
        { candidate_id: "c1", precision: "exact_address", map_position_label: "48 Willow Bend Lane, Riverside", label: null },
        { candidate_id: "c2", precision: "approximate_road", map_position_label: "Willow Bend Lane, Riverside", label: "Approximate; your driver will call" }] }
      : { place_id: PLACE, revision: 2, status: "confirmed", precision: "exact_address", label: null, provider_eligible: true, attribution: ATTRIBUTION };
    return new Response(JSON.stringify({ value }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const source = createPlaceCheckSource({ currentWard: () => WARD, currentSessionGeneration: () => "1",
    lifecycleSignal: new AbortController().signal, csrf: async () => "csrf", fetcher });
  const states: PlaceCheckState[] = [];
  const controller = createPlaceCheckController(source, target, state => { states.push(state); });
  const html = () => renderToStaticMarkup(createElement(PlaceCheckView, { target: { ...target, typedText: controller.typedText() },
    state: controller.current(), check() {}, pick() {}, confirm() {} }));
  return { calls, reads, controller, html };
}

test("nothing is sent until the member presses check, and no confirm goes out until a shown candidate is picked", async () => {
  const { calls, reads, controller, html } = harness();
  // Before the member's own saved text is known, nothing is offered and a check sends nothing.
  assert.equal(html(), ""); await controller.check();
  await controller.start();
  // The own read names only the saved record; it carries no address text and is not a lookup.
  assert.deepEqual(reads, [`/v1/places/own?owner_kind=driver_start&ref_id=${REQUEST}`]);
  // Rendered: the member sees the saved text and is told what pressing the button sends. Nothing has gone.
  assert.ok(html().includes(TYPED));
  assert.match(html(), /Check this address/);
  assert.match(html(), /Nothing is sent before that/);
  controller.pick("c1"); await controller.confirm();
  assert.equal(calls.length, 0);

  await controller.check();
  assert.deepEqual(calls.map(call => call.url), ["/v1/places/candidates"]);
  assert.deepEqual(calls[0]!.body, { owner_kind: "driver_start", ref_id: REQUEST, typed_text: TYPED });
  assert.match(html(), /48 Willow Bend Lane, Riverside/);
  assert.match(html(), /Approximate; your driver will call/);
  assert.ok(html().includes(ATTRIBUTION));

  // Candidates are on screen but none is picked: confirm sends nothing. Nor does a candidate that was not shown.
  await controller.confirm();
  controller.pick("not-shown"); await controller.confirm();
  assert.equal(calls.length, 1);

  controller.pick("c1"); await controller.confirm();
  assert.deepEqual(calls.map(call => call.url), ["/v1/places/candidates", `/v1/places/${PLACE}/confirm`]);
  assert.deepEqual(calls[1]!.body, { candidate_id: "c1" });
  assert.equal(controller.current().kind, "confirmed");
  assert.match(html(), /You confirmed where you start from/);
  assert.equal(reads.length, 1);
});

test("a reload shows the stored state, and without the saved text the widget offers nothing to send", async () => {
  const confirmed = harness({ status: 200, place: { place_id: PLACE, revision: 2, status: "confirmed", precision: "exact_address", label: null, provider_eligible: true, attribution: ATTRIBUTION } });
  await confirmed.controller.start();
  assert.equal(confirmed.controller.current().kind, "confirmed");
  // The saved address changed after a confirm: the server reports no confirmed place, so none is shown.
  const changed = harness({ status: 200, place: null });
  await changed.controller.start();
  assert.equal(changed.controller.current().kind, "idle");
  assert.doesNotMatch(changed.html(), /You confirmed/);
  // No own read and no text on screen: hidden, and check cannot send.
  const absent = harness({ status: 404 });
  await absent.controller.start(); await absent.controller.check();
  assert.equal(absent.html(), ""); assert.equal(absent.calls.length, 0);
});
