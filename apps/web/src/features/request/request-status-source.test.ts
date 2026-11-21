import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequestStatusSource } from "./request-status-source.ts";
const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const view = { requestId: id(1), version: 1, inputVersion: "1", occurrence: { occurrenceId: id(2), localDate: "2026-10-11", start: "11:00", venue: "Synthetic hall", changedSinceRequest: false, status: "scheduled", revision: 1 },
  pickup: { addressLine: "Fictional private address" }, riders: [{ personId: id(3), displayName: "Synthetic self", answer: "yes" }],
  legs: [{ leg: "outbound", intent: "required", state: "assigned", words: "assigned" }, { leg: "return", intent: "required", state: "unmet", words: "not arranged yet" }] };
test("fresh requester read exposes independent leg states and uses no persistent cache", async () => {
  const s = createRequestStatusSource({ currentWard: () => id(4), currentSessionGeneration: () => "own", lifecycleSignal: new AbortController().signal,
    fetcher: async (_url, options) => { assert.equal(options?.cache, "no-store"); assert.equal(options?.credentials, "same-origin"); return Response.json({ kind: "ready", view }); } });
  assert.deepEqual(await s.load(id(1)), { kind: "ready", view });
});
test("foreign session after private response is neutral and contains no old view", async () => {
  let generation = "own";
  const s = createRequestStatusSource({ currentWard: () => id(4), currentSessionGeneration: () => generation, lifecycleSignal: new AbortController().signal,
    fetcher: async () => { generation = "foreign"; return Response.json({ kind: "ready", view }); } });
  assert.deepEqual(await s.load(id(1)), { kind: "denied" });
});
test("failed reauthorization never reuses earlier private status", async () => {
  let response = Response.json({ kind: "ready", view });
  const s = createRequestStatusSource({ currentWard: () => id(4), currentSessionGeneration: () => "own", lifecycleSignal: new AbortController().signal, fetcher: async () => response });
  assert.equal((await s.load(id(1))).kind, "ready");
  response = Response.json({ family: "forbidden" }, { status: 403 }); assert.deepEqual(await s.load(id(1)), { kind: "denied" });
});
test("wrong request ID, missing return and duplicate leg cannot become a complete status", async () => {
  for (const bad of [{ ...view, requestId: id(9) }, { ...view, legs: [view.legs[0]] }, { ...view, legs: [view.legs[0], view.legs[0]] }]) {
    const s = createRequestStatusSource({ currentWard: () => id(4), currentSessionGeneration: () => "own", lifecycleSignal: new AbortController().signal,
      fetcher: async () => Response.json({ kind: "ready", view: bad }) });
    assert.deepEqual(await s.load(id(1)), { kind: "unavailable" });
  }
});

async function loadJson(payload: unknown) {
  return createRequestStatusSource({ currentWard: () => id(4), currentSessionGeneration: () => "own",
    lifecycleSignal: new AbortController().signal, fetcher: async () => Response.json({ kind: "ready", view: payload }) }).load(id(1));
}
const enumFields = [
  { name: "occurrence status", values: ["scheduled", "cancelled", "no_meeting"], nullable: false,
    replace: (value: unknown) => ({ ...view, occurrence: { ...view.occurrence, status: value } }) },
  { name: "leg direction", values: ["return"], nullable: false,
    replace: (value: unknown) => ({ ...view, legs: [view.legs[0], { ...view.legs[1], leg: value }] }) },
  { name: "leg intent", values: ["required", "declined"], nullable: false,
    replace: (value: unknown) => ({ ...view, legs: [view.legs[0], { ...view.legs[1], intent: value }] }) },
  { name: "leg state", values: ["awaiting_confirmation", "confirmed", "excluded_no_reply", "late_pending", "assigned", "unmet", "cancelled"], nullable: true,
    replace: (value: unknown) => ({ ...view, legs: [view.legs[0], { ...view.legs[1], state: value }] }) },
  { name: "leg words", values: ["requested", "assigned", "not arranged yet", "with leaders", "not on this week's plan", "cancelled"], nullable: true,
    replace: (value: unknown) => ({ ...view, legs: [view.legs[0], { ...view.legs[1], words: value }] }) },
];
for (const field of enumFields) {
  // Regression: String([literal]) and String([[literal]]) passed the enum check,
  // leaving raw arrays in a ready view whose renderer relies on strict literals.
  test(`${field.name} rejects coercible JSON arrays rather than returning a malformed ready view`, async () => {
    for (const literal of field.values) {
      for (const malformed of [[literal], [[literal]]]) {
        assert.deepEqual(await loadJson(field.replace(malformed)), { kind: "unavailable" });
      }
    }
  });
  test(`${field.name} keeps every genuine literal and its existing null contract`, async () => {
    for (const literal of field.values) {
      const payload = field.replace(literal);
      assert.deepEqual(await loadJson(payload), { kind: "ready", view: payload });
    }
    const payload = field.replace(null);
    assert.deepEqual(await loadJson(payload), field.nullable ? { kind: "ready", view: payload } : { kind: "unavailable" });
  });
  test(`${field.name} rejects other malformed JSON types and unknown strings`, async () => {
    for (const malformed of [[], {}, { value: field.values[0] }, true, false, 0, 1, "", "unknown", ` ${field.values[0]} `]) {
      assert.deepEqual(await loadJson(field.replace(malformed)), { kind: "unavailable" });
    }
  });
}

test("distinct direction arrays cannot impersonate a complete outbound and return pair", async () => {
  for (const directions of [[["outbound"], ["outbound"]], [["return"], ["return"]], [["outbound"], ["return"]]]) {
    assert.deepEqual(await loadJson({ ...view, legs: view.legs.map((leg, index) => ({ ...leg, leg: directions[index] })) }), { kind: "unavailable" });
  }
  const payload = { ...view, legs: [{ ...view.legs[1], intent: "declined", state: null, words: null }, view.legs[0]] };
  assert.deepEqual(await loadJson(payload), { kind: "ready", view: payload });
});

test("a fresh load never reuses a ready private view after malformed JSON or failed transport", async () => {
  let response = Response.json({ kind: "ready", view });
  const source = createRequestStatusSource({ currentWard: () => id(4), currentSessionGeneration: () => "own",
    lifecycleSignal: new AbortController().signal, fetcher: async (url, options) => {
      assert.equal(url, `/v1/demand/requests/${id(1)}`);
      assert.equal(options?.cache, "no-store"); assert.equal(options?.credentials, "same-origin");
      assert.equal(options?.redirect, "error"); assert.equal((options?.headers as Record<string,string>)["x-seats-ward"], id(4));
      return response;
    } });
  assert.equal((await source.load(id(1))).kind, "ready");
  response = Response.json({ kind: "ready", view: enumFields[3]!.replace(["unmet"]) });
  assert.deepEqual(await source.load(id(1)), { kind: "unavailable" });
  response = new Response("invalid JSON", { headers: { "content-type": "application/json" } });
  assert.deepEqual(await source.load(id(1)), { kind: "unavailable" });
  for (const status of [401, 403, 404]) {
    response = Response.json({ kind: "ready", view }, { status });
    assert.deepEqual(await source.load(id(1)), { kind: "denied" });
  }
});

test("ward, generation and abort changes while JSON is read discard all private status", async () => {
  for (const change of ["ward", "generation", "abort"] as const) {
    let ward = id(4), generation = "own";
    const controller = new AbortController();
    const source = createRequestStatusSource({ currentWard: () => ward, currentSessionGeneration: () => generation,
      lifecycleSignal: controller.signal, fetcher: async () => {
        const response = Response.json({ kind: "ready", view });
        const read = response.json.bind(response);
        response.json = async () => {
          const body: unknown = await read();
          if (change === "ward") ward = id(5);
          else if (change === "generation") generation = "other";
          else controller.abort();
          return body;
        };
        return response;
      } });
    assert.deepEqual(await source.load(id(1)), { kind: "denied" });
  }
});
