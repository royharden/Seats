import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createPlaceCheckController, type PlaceCheckState } from "./place-check-controller.ts";
import { createPlaceCheckSource, type PlaceTarget } from "./place-check-source.ts";
import { PlaceCheckView } from "./place-check.tsx";

const WARD = "11111111-1111-4111-8111-111111111111", REQUEST = "22222222-2222-4222-8222-222222222222", PLACE = "33333333-3333-4333-8333-333333333333";
const target: PlaceTarget = { ownerKind: "pickup", refId: REQUEST, typedText: "48 Willow Bend Lane (fictional)" };
const ATTRIBUTION = "Fictional recorded fixture";

function harness() {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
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
  const html = () => renderToStaticMarkup(createElement(PlaceCheckView, { target, state: controller.current(), check() {}, pick() {}, confirm() {} }));
  return { calls, controller, html };
}

test("nothing is sent until the member presses check, and no confirm goes out until a shown candidate is picked", async () => {
  const { calls, controller, html } = harness();
  // Mounted and rendered: the member is told what pressing the button sends, and nothing has gone.
  assert.match(html(), /Check this address/);
  assert.match(html(), /Nothing is sent before that/);
  controller.pick("c1"); await controller.confirm();
  assert.equal(calls.length, 0);

  await controller.check();
  assert.deepEqual(calls.map(call => call.url), ["/v1/places/candidates"]);
  assert.deepEqual(calls[0]!.body, { owner_kind: "pickup", ref_id: REQUEST, typed_text: target.typedText });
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
  assert.match(html(), /You confirmed where your pickup is/);
});
