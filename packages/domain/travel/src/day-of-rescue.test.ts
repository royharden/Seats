/**
 * Remaining day-of helpers. No database.
 * what_bug_this_catches: a return rescue starting a driver offer, a release
 * dropping someone outside the chosen scope, or a correction rewriting history.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applySupportBlock,
  contactProjection,
  correctCompletion,
  driverCannotWait,
  releaseReturn,
  reportDriverNoShow,
  rescuePath,
  type CompletionEntry,
} from "./day-of.ts";

const lateClose = "2026-10-25T14:00:00Z";

test("applySupportBlock names both stranded people and alerts leaders", () => {
  const result = applySupportBlock(["a", "b"]);
  assert.equal(result.code, "leaders_only");
  assert.equal(result.leadersAlerted, true);
  assert.equal(result.visible.stranded, "a,b");
});

test("driverCannotWait alerts leaders", () => {
  const result = driverCannotWait();
  assert.equal(result.code, "alerted");
  assert.equal(result.leadersAlerted, true);
  assert.equal(result.visible.leaderText, "driver cannot wait");
});

test("releaseReturn keeps people outside the scope and people who keep their own seat", () => {
  const result = releaseReturn([
    { personId: "a", inChosenScope: true, ownAnswerKeepsSeat: false },
    { personId: "b", inChosenScope: false, ownAnswerKeepsSeat: false },
    { personId: "c", inChosenScope: true, ownAnswerKeepsSeat: true },
  ]);
  assert.equal(result.code, "committed");
  assert.equal(result.visible.released, "a");
  assert.equal(result.visible.kept, "b,c");
  assert.equal(result.visible.outbound, "unchanged");
  assert.equal(result.leadersAlerted, true);
});

test("a rider no-show report is not upheld, completed, or attendance", () => {
  const result = reportDriverNoShow();
  assert.equal(result.code, "committed");
  assert.equal(result.visible.upheld, "false");
  assert.equal(result.visible.completed, "false");
  assert.equal(result.visible.attendance, "false");
  assert.equal(result.leadersAlerted, true);
});

test("rescuePath is leaders-only for a return and for outbound at late close", () => {
  assert.deepEqual(rescuePath("return", "2026-10-25T13:00:00Z", lateClose), {
    code: "leaders_only",
    driverOfferStarted: false,
    requiresDriverYes: false,
  });
  assert.deepEqual(rescuePath("outbound", "2026-10-25T13:59:00Z", lateClose), {
    code: "late_offer",
    driverOfferStarted: true,
    requiresDriverYes: true,
  });
  assert.deepEqual(rescuePath("outbound", lateClose, lateClose), {
    code: "leaders_only",
    driverOfferStarted: false,
    requiresDriverYes: false,
  });
});

test("correctCompletion appends and leaves the earlier array unchanged", () => {
  const earlier: CompletionEntry = {
    legId: "leg-1",
    state: "completed",
    actorId: "driver-1",
    at: "2026-10-25T15:00:00Z",
    reason: null,
  };
  const history = [earlier];
  const correction: CompletionEntry = {
    legId: "leg-1",
    state: "corrected",
    actorId: "leader-1",
    at: "2026-10-25T16:00:00Z",
    reason: "wrong rider",
  };
  const result = correctCompletion(history, correction);
  assert.deepEqual(result.history, [earlier, correction]);
  assert.equal(result.pastPlansRewritten, false);
  assert.deepEqual(history, [earlier]);
});

test("assisted and unconsenting contact projections stay distinct", () => {
  assert.deepEqual(contactProjection("assisted"), {
    phone: "companionship",
    address: "stop",
    textRecipient: "companionship",
  });
  assert.deepEqual(contactProjection("unconsenting"), {
    phone: "hidden",
    address: "stop",
    textRecipient: "none",
  });
});

// what_bug_this_catches: unverified current time or cutoff falls through to an
// automatic rescue offer, or unsupported runtime values execute coercion hooks.
for (const [label, now, cutoff] of [
  ["invalid now", "not-an-instant", lateClose],
  ["invalid lateClose", "2026-10-25T13:59:00Z", "not-an-instant"],
  ["empty now", "", lateClose],
  ["empty lateClose", "2026-10-25T13:59:00Z", ""],
] as const) test(`rescuePath refuses outbound ${label}`, () => {
  assert.deepEqual(rescuePath("outbound", now, cutoff), {
    code: "leaders_only", driverOfferStarted: false, requiresDriverYes: false,
  });
});

for (const field of ["now", "lateClose"] as const) test(`rescuePath rejects unsupported runtime ${field} without coercion`, () => {
  let coercions = 0;
  const coercible = { toString() { coercions++; return "2026-10-25T13:59:00Z"; } };
  const values: unknown[] = [undefined, null, NaN, Infinity, -Infinity, 0, true,
    [], {}, new Date(lateClose), new String(lateClose), Symbol("not-an-instant"), coercible];
  for (const value of values) {
    const now = field === "now" ? value as string : "2026-10-25T13:59:00Z";
    const cutoff = field === "lateClose" ? value as string : lateClose;
    assert.deepEqual(rescuePath("outbound", now, cutoff), {
      code: "leaders_only", driverOfferStarted: false, requiresDriverYes: false,
    });
  }
  assert.equal(coercions, 0);
});

test("rescuePath retains strict outbound before, equal and after cutoff decisions", () => {
  assert.deepEqual(rescuePath("outbound", "2026-10-25T13:59:59.999Z", lateClose), {
    code: "late_offer", driverOfferStarted: true, requiresDriverYes: true,
  });
  for (const now of [lateClose, "2026-10-25T14:00:00.001Z"]) {
    assert.deepEqual(rescuePath("outbound", now, lateClose), {
      code: "leaders_only", driverOfferStarted: false, requiresDriverYes: false,
    });
  }
});

test("rescuePath compares equivalent explicit offsets as instants", () => {
  assert.deepEqual(rescuePath("outbound", "2026-10-25T09:59:00-04:00", "2026-10-25T16:00:00+02:00"), {
    code: "late_offer", driverOfferStarted: true, requiresDriverYes: true,
  });
  assert.deepEqual(rescuePath("outbound", "2026-10-25T10:00:00-04:00", "2026-10-25T16:00:00+02:00"), {
    code: "leaders_only", driverOfferStarted: false, requiresDriverYes: false,
  });
});

test("rescuePath return is always leaders-only with valid or unverified time", () => {
  for (const [now, cutoff] of [
    ["2026-10-25T13:59:00Z", lateClose], [lateClose, lateClose],
    ["2026-10-25T14:01:00Z", lateClose], ["not-an-instant", "not-an-instant"],
    [undefined, Symbol("not-an-instant")],
  ] as const) assert.deepEqual(rescuePath("return", now as string, cutoff as string), {
    code: "leaders_only", driverOfferStarted: false, requiresDriverYes: false,
  });
});

test("rescuePath leaves frozen caller inputs unchanged", () => {
  const inputs = Object.freeze([
    Object.freeze({ leg: "outbound" as const, now: "2026-10-25T13:59:00Z", cutoff: lateClose }),
    Object.freeze({ leg: "outbound" as const, now: "not-an-instant", cutoff: lateClose }),
  ]);
  const before = JSON.stringify(inputs);
  for (const input of inputs) rescuePath(input.leg, input.now, input.cutoff);
  assert.equal(JSON.stringify(inputs), before);
  assert.ok(inputs.every(Object.isFrozen));
});
