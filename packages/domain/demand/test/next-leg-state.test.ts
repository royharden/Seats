import assert from "node:assert/strict";
import { test } from "node:test";
import type { RiderStanding } from "../src/answer-rules.ts";
import { nextLegState, type LegRecord } from "../src/answers.ts";

const close = new Date("2026-10-17T12:00:00Z");
const resolveCutoff = new Date("2026-10-17T18:00:00Z");
const marks = { close, resolveCutoff };
const beforeClose = new Date("2026-10-17T11:00:00Z");
const atClose = new Date("2026-10-17T12:00:00Z");

function leg(patch: Partial<LegRecord> = {}): LegRecord {
  return { leg: "outbound", intent: "required", state: null, reasonClass: null, ...patch };
}
function standing(effective: RiderStanding["effective"], comingSince: Date | null): RiderStanding {
  return { personId: "rider-" + String(effective) + "-" + String(comingSince?.getTime() ?? "none"), effective, comingSince };
}

test("a declined intent returns a null state", () => {
  assert.deepEqual(nextLegState(leg({ intent: "declined", state: "confirmed" }), [], beforeClose, marks),
    { state: null, reasonClass: null });
});

test("assigned is kept", () => {
  assert.deepEqual(nextLegState(leg({ state: "assigned" }), [], beforeClose, marks),
    { state: "assigned", reasonClass: null });
});

test("unmet is kept", () => {
  assert.deepEqual(nextLegState(leg({ state: "unmet" }), [], beforeClose, marks),
    { state: "unmet", reasonClass: null });
});

test("cancelled with a reason other than answered_no is kept", () => {
  assert.deepEqual(nextLegState(leg({ state: "cancelled", reasonClass: "withdrawn" }), [], beforeClose, marks),
    { state: "cancelled", reasonClass: "withdrawn" });
});

test("the earliest comingSince before the resolve cutoff returns confirmed", () => {
  const standings = [
    standing("yes", new Date("2026-10-17T19:00:00Z")),
    standing("yes", new Date("2026-10-17T17:00:00Z")),
  ];
  assert.deepEqual(nextLegState(leg(), standings, atClose, marks), { state: "confirmed", reasonClass: null });
});

test("comingSince at the resolve cutoff returns late_pending", () => {
  assert.deepEqual(nextLegState(leg(), [standing("yes", resolveCutoff)], atClose, marks),
    { state: "late_pending", reasonClass: null });
});

test("cancelled answered_no stays cancelled answered_no", () => {
  assert.deepEqual(nextLegState(leg({ state: "cancelled", reasonClass: "answered_no" }), [], beforeClose, marks),
    { state: "cancelled", reasonClass: "answered_no" });
});

test("every standing no returns cancelled answered_no", () => {
  const standings = [standing("no", null), standing("no", null)];
  assert.deepEqual(nextLegState(leg(), standings, beforeClose, marks),
    { state: "cancelled", reasonClass: "answered_no" });
});

test("no coming answer before close returns awaiting_confirmation", () => {
  assert.deepEqual(nextLegState(leg(), [], beforeClose, marks),
    { state: "awaiting_confirmation", reasonClass: null });
});

test("no coming answer at close returns excluded_no_reply", () => {
  assert.deepEqual(nextLegState(leg(), [], atClose, marks),
    { state: "excluded_no_reply", reasonClass: null });
});
