/** Late phase, meeting start, offer wait, and dispatch. No database. */
import assert from "node:assert/strict";
import test from "node:test";
import { dispatchDecision, meetingStarted, offerWaitMs, phaseAt, type LateBounds } from "./phase.ts";

const bounds: LateBounds = {
  ordinaryClose: "2026-10-25T12:00:00Z",
  reSolveCutoff: "2026-10-25T13:00:00Z",
  lateClose: "2026-10-25T14:00:00Z",
  requestCutoff: "2026-10-25T15:00:00Z",
  meetingStart: "2026-10-25T15:30:00Z",
};

test("phaseAt steps forward when an instant equals a bound", () => {
  // what_bug_this_catches: 12:00 still ordinary, or 15:00 still open to leaders.
  assert.equal(phaseAt("2026-10-25T11:59:59Z", bounds), "ordinary");
  assert.equal(phaseAt("2026-10-25T12:00:00Z", bounds), "late_demand");
  assert.equal(phaseAt("2026-10-25T12:59:59Z", bounds), "late_demand");
  assert.equal(phaseAt("2026-10-25T13:00:00Z", bounds), "insertion");
  assert.equal(phaseAt("2026-10-25T13:59:59Z", bounds), "insertion");
  assert.equal(phaseAt("2026-10-25T14:00:00Z", bounds), "leaders_late");
  assert.equal(phaseAt("2026-10-25T14:59:59Z", bounds), "leaders_late");
  assert.equal(phaseAt("2026-10-25T15:00:00Z", bounds), "intake_closed");
});

test("the meeting starts at the meeting instant", () => {
  // what_bug_this_catches: the meeting counted as started one second early.
  assert.equal(meetingStarted("2026-10-25T15:29:59Z", bounds), false);
  assert.equal(meetingStarted("2026-10-25T15:30:00Z", bounds), true);
});

test("offer wait is fifteen minutes, half the remainder, or zero", () => {
  // what_bug_this_catches: a thirty-minute remainder halved, or a closed window still waiting.
  assert.equal(offerWaitMs("2026-10-25T13:00:00Z", "2026-10-25T14:00:00Z"), 900_000);
  assert.equal(offerWaitMs("2026-10-25T13:45:00Z", "2026-10-25T14:00:00Z"), 450_000);
  assert.equal(offerWaitMs("2026-10-25T13:30:00Z", "2026-10-25T14:00:00Z"), 900_000);
  assert.equal(offerWaitMs("2026-10-25T14:00:00Z", "2026-10-25T14:00:00Z"), 0);
});

test("dispatch waits only while quiet covers now and not the whole late window", () => {
  // what_bug_this_catches: a fully quiet late window still dispatching, or the quiet end still deferring.
  const start = "2026-10-25T12:00:00Z";
  const close = "2026-10-25T14:00:00Z";
  assert.equal(dispatchDecision("2026-10-25T12:30:00Z", start, close, null), "dispatch");
  assert.equal(dispatchDecision("2026-10-25T12:30:00Z", start, close, { start, end: close }), "leaders_only");
  assert.equal(dispatchDecision("2026-10-25T13:00:00Z", start, close, {
    start: "2026-10-25T12:30:00Z",
    end: "2026-10-25T13:30:00Z",
  }), "defer_quiet");
  assert.equal(dispatchDecision("2026-10-25T13:30:00Z", start, close, {
    start: "2026-10-25T13:00:00Z",
    end: "2026-10-25T13:30:00Z",
  }), "dispatch");
});

test("an unparseable instant is refused by name", () => {
  // what_bug_this_catches: a bad clock value becoming a phase instead of a named error.
  assert.throws(() => phaseAt("nope", bounds), { name: "Error", message: "Unparseable instant: nope" });
});
