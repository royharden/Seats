/**
 * Pure day-of helpers. No database and no message send.
 * what_bug_this_catches: a rider marking not boarded, a lone 12-year-old
 * left without support, or a mid-trip destination edit.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  contactProjection,
  editDestination,
  markNotBoarded,
  nearArrival,
  remainingSupport,
  requestReturnChange,
  suggestedWaitElapsed,
  upholdNoShow,
  type Actor,
  type Occupant,
} from "./day-of.ts";

const driver: Actor = { role: "driver", personId: "driver-1" };
const otherDriver: Actor = { role: "driver", personId: "driver-2" };
const rider: Actor = { role: "rider", personId: "rider-1" };
const timer: Actor = { role: "timer", personId: "timer-1" };
const leader: Actor = { role: "leader", personId: "leader-1" };
const person = (personId: string, age: number): Occupant => ({ personId, age, ownAnswerKeepsSeat: false });

test("only the assigned driver marks not boarded", () => {
  const marked = markNotBoarded(driver, "driver-1");
  assert.equal(marked.notBoarded, true);
  assert.equal(marked.visible.riderState, "not boarded");
  for (const actor of [rider, timer, otherDriver]) {
    const refused = markNotBoarded(actor, "driver-1");
    assert.equal(refused.code, "forbidden");
    assert.equal(refused.notBoarded, false);
  }
});

test("the suggested wait alerts leaders and does not mark not boarded", () => {
  const result = suggestedWaitElapsed();
  assert.equal(result.code, "alerted");
  assert.equal(result.notBoarded, false);
  assert.equal(result.leadersAlerted, true);
});

test("remaining support allows no minor, strands a lone 12-year-old, and allows 12 with 13", () => {
  assert.deepEqual(remainingSupport([person("adult", 30)]), { allowed: true, strandedPersonIds: [] });
  assert.deepEqual(remainingSupport([person("child", 12)]), { allowed: false, strandedPersonIds: ["child"] });
  assert.deepEqual(remainingSupport([person("child", 12), person("teen", 13)]), { allowed: true, strandedPersonIds: [] });
});

test("a rider can change the return before the meeting, and only a leader can after it starts", () => {
  assert.equal(requestReturnChange(rider, false).code, "committed");
  assert.equal(requestReturnChange(rider, true).code, "leaders_only");
  assert.equal(requestReturnChange(leader, true).code, "committed");
});

test("the destination is editable before the trip and forbidden once it starts", () => {
  const before = editDestination(false);
  assert.equal(before.code, "committed");
  assert.match(before.visible.destination ?? "", /editable before the trip/);
  const during = editDestination(true);
  assert.equal(during.code, "forbidden");
  assert.match(during.visible.riderText ?? "", /destination cannot be changed mid-trip/);
});

test("a leader upholds a no-show and a driver cannot", () => {
  assert.equal(upholdNoShow(leader).code, "committed");
  assert.equal(upholdNoShow(driver).code, "forbidden");
});

test("near arrival sends inside fifteen minutes and expires at fifteen or after pickup", () => {
  const sentAt = "2026-10-25T14:00:00Z";
  assert.deepEqual(nearArrival(sentAt, "2026-10-25T14:10:00Z", false), { send: true, state: "sent" });
  assert.deepEqual(nearArrival(sentAt, "2026-10-25T14:15:00Z", false), { send: false, state: "expired" });
  assert.deepEqual(nearArrival(sentAt, "2026-10-25T14:01:00Z", true), { send: false, state: "expired" });
});

test("contact projection follows the audience", () => {
  assert.deepEqual(contactProjection("minor"), { phone: "guardian", address: "stop", textRecipient: "guardian" });
  assert.equal(contactProjection("grant_ended").phone, "hidden");
  assert.equal(contactProjection("grant_ended").address, "hidden");
  assert.equal(contactProjection("adult_consented").phone, "rider_if_allowed");
});

// what_bug_this_catches: unverified or backward notice age falls through to a
// successful send decision, or unsupported values execute coercion hooks.
for (const [label, sentAt, now] of [
  ["invalid sentAt", "not-an-instant", "2026-10-25T14:10:00Z"],
  ["invalid now", "2026-10-25T14:00:00Z", "not-an-instant"],
  ["empty sentAt", "", "2026-10-25T14:10:00Z"],
  ["empty now", "2026-10-25T14:00:00Z", ""],
  ["backward now", "2026-10-25T14:00:00Z", "2026-10-25T13:59:59.999Z"],
] as const) test(`near arrival refuses ${label}`, () => {
  assert.deepEqual(nearArrival(sentAt, now, false), { send: false, state: "expired" });
});

for (const field of ["sentAt", "now"] as const) test(`near arrival rejects unsupported runtime ${field} without coercion`, () => {
  let coercions = 0;
  const coercible = { toString() { coercions++; return "2026-10-25T14:00:00Z"; } };
  const values: unknown[] = [undefined, null, NaN, Infinity, -Infinity, 0, true,
    [], {}, new Date("2026-10-25T14:00:00Z"), new String("2026-10-25T14:00:00Z"), Symbol("not-an-instant"), coercible];
  for (const value of values) {
    const sentAt = field === "sentAt" ? value as string : "2026-10-25T14:00:00Z";
    const now = field === "now" ? value as string : "2026-10-25T14:10:00Z";
    assert.deepEqual(nearArrival(sentAt, now, false), { send: false, state: "expired" });
  }
  assert.equal(coercions, 0);
});

test("near arrival preserves zero age, last valid millisecond and exact fifteen-minute expiry", () => {
  const sentAt = "2026-10-25T14:00:00Z";
  assert.deepEqual(nearArrival(sentAt, sentAt, false), { send: true, state: "sent" });
  assert.deepEqual(nearArrival(sentAt, "2026-10-25T14:14:59.999Z", false), { send: true, state: "sent" });
  assert.deepEqual(nearArrival(sentAt, "2026-10-25T14:15:00Z", false), { send: false, state: "expired" });
});

test("near arrival compares equivalent explicit offsets as instants", () => {
  assert.deepEqual(nearArrival("2026-10-25T10:00:00-04:00", "2026-10-25T14:00:00Z", false), { send: true, state: "sent" });
  assert.deepEqual(nearArrival("2026-10-25T16:00:00+02:00", "2026-10-25T10:10:00-04:00", false), { send: true, state: "sent" });
  assert.deepEqual(nearArrival("2026-10-25T10:00:00-04:00", "2026-10-25T16:15:00+02:00", false), { send: false, state: "expired" });
});

test("near arrival pickup-passed override suppresses valid, invalid and backward clocks", () => {
  for (const [sentAt, now] of [
    ["2026-10-25T14:00:00Z", "2026-10-25T14:00:00Z"],
    ["not-an-instant", "not-an-instant"],
    ["2026-10-25T14:00:00Z", "2026-10-25T13:59:59.999Z"],
  ] as const) assert.deepEqual(nearArrival(sentAt, now, true), { send: false, state: "expired" });
});

test("near arrival decisions leave frozen caller inputs unchanged", () => {
  const inputs = Object.freeze([
    Object.freeze({ sentAt: "2026-10-25T14:00:00Z", now: "2026-10-25T14:10:00Z", pickupPassed: false }),
    Object.freeze({ sentAt: "not-an-instant", now: "2026-10-25T14:10:00Z", pickupPassed: false }),
  ]);
  const before = JSON.stringify(inputs);
  for (const input of inputs) nearArrival(input.sentAt, input.now, input.pickupPassed);
  assert.equal(JSON.stringify(inputs), before);
  assert.equal(Object.isFrozen(inputs), true);
  assert.ok(inputs.every(Object.isFrozen));
});
