import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { RequestStatus, type RequestStatusState } from "./request-status.tsx";
const state: RequestStatusState = { kind: "ready", view: { requestId: "own", version: 1, inputVersion: "1",
  occurrence: { occurrenceId: "sunday", localDate: "2026-10-11", start: "11:00", venue: "Synthetic hall", status: "scheduled", revision: 1, changedSinceRequest: false },
  riders: [{ personId: "self", displayName: "Synthetic self", answer: "yes" }], pickup: { addressLine: "Fictional private pickup" },
  legs: [{ leg: "outbound", intent: "required", state: "assigned", words: "assigned" }, { leg: "return", intent: "required", state: "unmet", words: "not arranged yet" }] } };
const render = (value: RequestStatusState) => renderToStaticMarkup(createElement(RequestStatus, { state: value, onRefresh() {}, onLeaderHelp() {} }));
test("assigned outbound leaves unmet return and leader action explicit without implying driver acknowledgement", () => {
  const html = render(state);
  assert.match(html, /Outbound status/); assert.match(html, /Return status/); assert.match(html, /not arranged yet/);
  assert.match(html, /Ask leaders for help/); assert.match(html, /Assigned does not mean the driver has acknowledged/);
  assert.doesNotMatch(html, /driver confirmed|completed|all arranged/);
});
test("declined return is not requested, never unmet or requiring a leader action", () => {
  const html = render({ kind: "ready", view: { ...state.view, legs: [state.view.legs[0]!, { leg: "return", intent: "declined", state: null, words: null }] } });
  assert.match(html, /not requested/); assert.doesNotMatch(html, /not arranged yet|Ask leaders for help/);
});
test("a fully cancelled request offers asking again only when the host allows it; an open one never does", () => {
  const cancelled = { leg: "outbound" as const, intent: "required" as const, state: "cancelled" as const, words: null };
  const withdrawn: RequestStatusState = { kind: "ready", view: { ...state.view, legs: [cancelled, { ...cancelled, leg: "return" }] } };
  const again = (value: RequestStatusState) => renderToStaticMarkup(createElement(RequestStatus, { state: value, onRefresh() {}, onLeaderHelp() {}, onRequestAgain() {} }));
  assert.match(again(withdrawn), /Ask for a ride on this date again/); assert.doesNotMatch(again(withdrawn), /Cancel this ride request/);
  assert.doesNotMatch(render(withdrawn), /Ask for a ride on this date again/);
  assert.doesNotMatch(again(state), /Ask for a ride on this date again/);
  // One leg cancelled and one still wanted is an open request.
  assert.doesNotMatch(again({ kind: "ready", view: { ...state.view, legs: [cancelled, state.view.legs[1]!] } }), /Ask for a ride on this date again/);
});
test("denied/unavailable/loading branches do not render old private projection", () => {
  for (const kind of ["denied", "unavailable", "loading"] as const) {
    const html = render({ kind }); assert.doesNotMatch(html, /Fictional private pickup|Synthetic hall|Synthetic self/);
    assert.match(html, /Check again/);
  }
});
