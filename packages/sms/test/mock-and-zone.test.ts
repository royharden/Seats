/** Mock receipts, calendar days, zone conversion, and token hash. No network and no Twilio. */
import assert from "node:assert/strict";
import test from "node:test";
import { tokenHash } from "../../domain/messaging/src/worker-lease.ts";
import { submitMock } from "../src/mock-provider.ts";
import { addCalendarDays, partsInZone, sameLocalMinute, zonedToUtc } from "../src/time.ts";

const zone = "America/New_York";

test("item 1 mock receipts stay mock delivery", () => {
  // what_bug_this_catches: a mock acceptance labeled or logged as a carrier send.
  const accepted = submitMock("accept");
  assert.equal(accepted.transport, "mock");
  assert.equal(accepted.label, "mock delivery");
  assert.equal(accepted.outcome, "mock_accepted");
  assert.equal(accepted.bodyLogged, false);
  assert.equal(submitMock("definite_reject").outcome, "definite_reject");
  assert.equal(submitMock("timeout_after_possible_accept").outcome, "uncertain");
  assert.equal(submitMock("definite_reject").label, "mock delivery");
  assert.equal(submitMock("timeout_after_possible_accept").label, "mock delivery");
});

test("item 2 calendar addition crosses month ends and the leap day", () => {
  // what_bug_this_catches: January 31 plus one day staying in January, or 2026 treated as a leap year.
  assert.deepEqual(addCalendarDays({ year: 2026, month: 1, day: 31 }, 1), { year: 2026, month: 2, day: 1 });
  assert.deepEqual(addCalendarDays({ year: 2026, month: 10, day: 23 }, 2), { year: 2026, month: 10, day: 25 });
  assert.deepEqual(addCalendarDays({ year: 2024, month: 2, day: 28 }, 1), { year: 2024, month: 2, day: 29 });
  assert.deepEqual(addCalendarDays({ year: 2024, month: 2, day: 29 }, 1), { year: 2024, month: 3, day: 1 });
  assert.deepEqual(addCalendarDays({ year: 2026, month: 3, day: 1 }, -1), { year: 2026, month: 2, day: 28 });
});

test("item 3 New York wall time converts across the autumn offset", () => {
  // what_bug_this_catches: November 2 still using the October four-hour offset.
  const october = zonedToUtc({ year: 2026, month: 10, day: 25, hour: 11, minute: 0, second: 0 }, zone);
  assert.equal(october.toISOString(), "2026-10-25T15:00:00.000Z");
  assert.deepEqual(partsInZone(october, zone), { year: 2026, month: 10, day: 25, hour: 11, minute: 0, second: 0 });
  assert.equal(sameLocalMinute(october, zone, 11, 0), true);
  assert.equal(sameLocalMinute(october, zone, 11, 1), false);
  const november = zonedToUtc({ year: 2026, month: 11, day: 2, hour: 11, minute: 0, second: 0 }, zone);
  assert.equal(november.toISOString(), "2026-11-02T16:00:00.000Z");
});

test("tokenHash is SHA-256 hex of abc, empty, and seats", () => {
  // what_bug_this_catches: abc hashed to the mistyped digest instead of its real SHA-256.
  assert.equal(tokenHash("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(tokenHash(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.equal(tokenHash("seats"), "2530aa222c31f46dda5c7f589aeb063ad0e7c3be5fb0dd8e23bb38f620366c90");
});

test("January 11:00 New York is 16:00 UTC", () => {
  // what_bug_this_catches: a January wall time still using the summer four-hour offset.
  const january = zonedToUtc({ year: 2026, month: 1, day: 15, hour: 11, minute: 0, second: 0 }, zone);
  assert.equal(january.toISOString(), "2026-01-15T16:00:00.000Z");
  assert.equal(partsInZone(january, zone).hour, 11);
});

test("July 11:00 New York is 15:00 UTC", () => {
  // what_bug_this_catches: a July wall time still using the winter five-hour offset.
  const july = zonedToUtc({ year: 2026, month: 7, day: 15, hour: 11, minute: 0, second: 0 }, zone);
  assert.equal(july.toISOString(), "2026-07-15T15:00:00.000Z");
  assert.equal(partsInZone(july, zone).hour, 11);
});
