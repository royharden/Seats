import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DriverProgress } from "./progress.tsx";
import type { ProgressPanelState } from "./progress-controller.ts";
const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const state: ProgressPanelState = { kind: "ready", command: "idle", legs: ["outbound", "return"].map((direction, index) => {
  const selected = { occurrenceId: id(1), assignmentId: id(index + 2), direction: direction as "outbound" | "return" };
  return { selected, result: { kind: "ready", view: { ...selected, progressVersion: 2, context: { tenantId: id(8), occurrenceId: id(1), tenantVersion: 19,
    occurrenceRevision: 4, inputVersion: 7, planRevision: 1, stopPositions: [0, 1] },
    people: [{ personId: id(4), latest: index ? "boarded" : "unknown", eventId: index ? id(5) : null }],
    notHere: [], location: index ? { stopPosition: 0, eventId: id(5) } : null } } };
}) };
const render = (value: ProgressPanelState) => renderToStaticMarkup(createElement(DriverProgress, { state: value, record() {}, retry() {}, reload() {} }));
test("both leg views expose explicit actions and no contact, attendance, automatic completion or raw IDs", () => {
  const html = render(state); assert.match(html, /Outbound assignment/); assert.match(html, /Return assignment/);
  for (const text of ["Arrived at this stop", "Departed this stop", "Boarded", "Not here", "Not boarded", "Dropped off"]) assert.ok(html.includes(text));
  assert.match(html, /Not here does not mark someone not boarded or release their return/);
  assert.match(html, /Reports do not acknowledge a plan/); assert.doesNotMatch(html, /10000000|tel:|address|phone/);
});
for (const kind of ["loading", "denied", "unavailable", "no_plan"] as const) test(`${kind} contains no old private leg or report controls`, () => {
  const html = render({ kind, legs: [], command: "idle" }); assert.doesNotMatch(html, /Outbound assignment|Assigned rider|Arrived at this stop/);
});
test("unknown outcome offers exact retry without suggesting it was saved", () => {
  const html = render({ kind: "unavailable", legs: [], command: "uncertain" }); assert.match(html, /outcome of your report is unknown/);
  assert.match(html, /Retry the same report/); assert.doesNotMatch(html, /Your observation was recorded|Arrived at this stop/);
});
