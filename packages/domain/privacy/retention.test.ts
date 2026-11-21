import assert from "node:assert/strict";
import test from "node:test";
import {
  assistedReviewDates,
  configureProvisional,
  driverContactOpen,
  INITIAL_RETENTION,
  planShortenedRetention,
  requestSelfDeletion,
} from "./retention.ts";

test("retention rejects malformed windows and keeps warning before expiry", () => {
  // what_bug_this_catches: NaN/negative retention and reversed warning/expiry silently authorizing deletion.
  for (const days of [-1, 0, NaN, Infinity, 1.5]) {
    assert.deepEqual(configureProvisional(INITIAL_RETENTION, "sms-bodies", days, "2026-10-12"), { error: "invalid-window" });
  }
  assert.deepEqual(configureProvisional(INITIAL_RETENTION, "assisted-inactivity-expire", 100, "2026-10-12"), { error: "invalid-window" });
  assert.deepEqual(configureProvisional(INITIAL_RETENTION, "sms-bodies", 14, "2026-02-30"), { error: "invalid-window" });
});

test("contact revocation compares instants across offsets and malformed dates deny", () => {
  // what_bug_this_catches: lexicographic timestamp comparison leaving revoked contact open.
  assert.equal(driverContactOpen({ revokedAt: "2026-10-11T12:00:00-04:00", lastPromisedLegAt: "2026-10-11T17:00:00Z", now: "2026-10-11T16:01:00Z" }), false);
  assert.equal(driverContactOpen({ revokedAt: "bad", lastPromisedLegAt: "2026-10-11T17:00:00Z", now: "2026-10-11T16:01:00Z" }), false);
  assert.equal(driverContactOpen({ revokedAt: null, lastPromisedLegAt: "2026-10-11T17:00:00Z", now: "2026-10-11T16:01:00Z", windowHours: -2 }), false);
});

test("retention windows keep their authority labels and AI payload stays off", () => {
  // what_bug_this_catches: treating a provisional duration as accepted, or inventing an AI retention period
  const assisted = INITIAL_RETENTION.windows.find((item) => item.id === "assisted-inactivity-expire");
  assert.equal(assisted?.authority, "provisional-r2-24");
  assert.equal(assisted?.days, 180);
  const undo = INITIAL_RETENTION.windows.find((item) => item.id === "deletion-undo");
  assert.equal(undo?.authority, "accepted-oi-a8");
  assert.equal(INITIAL_RETENTION.aiPayloadPersistence, "disabled");
  assert.equal("error" in (configureProvisional(INITIAL_RETENTION, "ai-payload", 7, "2026-10-09") as object), true);
});

test("a provisional duration can change without erasing stored rows", () => {
  // what_bug_this_catches: a shorter retention setting deleting rows that the previous policy still covers
  const next = configureProvisional(INITIAL_RETENTION, "sms-bodies", 14, "2026-10-12");
  assert.equal("version" in next, true);
  if ("version" in next) {
    assert.equal(next.version, 2);
    assert.equal(next.windows.find((item) => item.id === "sms-bodies")?.days, 14);
    assert.equal(INITIAL_RETENTION.windows.find((item) => item.id === "sms-bodies")?.days, 30);
  }
  assert.deepEqual(planShortenedRetention(4), { erased: 0, held: 4 });
  const accepted = configureProvisional(INITIAL_RETENTION, "deletion-undo", 7, "2026-10-12");
  assert.deepEqual(accepted, { error: "not-provisional" });
});

test("BL-061 assisted review dates and self-delete undo stay configurable", () => {
  // what_bug_this_catches: hard-coding 150/180 or leaving sessions and contact grants open after deletion
  assert.deepEqual(assistedReviewDates("2026-05-14"), { warnOn: "2026-10-11", expireOn: "2026-11-10" });
  const deletion = requestSelfDeletion("lena", "2026-10-10T19:00:00Z");
  assert.equal(deletion.sessionsEnded, true);
  assert.equal(deletion.contactGrantsRevoked, true);
  assert.equal(deletion.purgeOn, "2026-11-09");
  assert.equal(deletion.status, "pending-undo");
});

test("driver contact ends at once on revoke and otherwise after the provisional window", () => {
  // what_bug_this_catches: a bearer link still disclosing contact after a block or after three hours
  assert.equal(driverContactOpen({
    revokedAt: "2026-10-11T15:40:00Z",
    lastPromisedLegAt: "2026-10-11T16:00:00Z",
    now: "2026-10-11T15:41:00Z",
  }), false);
  assert.equal(driverContactOpen({
    revokedAt: null,
    lastPromisedLegAt: "2026-10-11T16:00:00Z",
    now: "2026-10-11T18:59:00Z",
  }), true);
  assert.equal(driverContactOpen({
    revokedAt: null,
    lastPromisedLegAt: "2026-10-11T16:00:00Z",
    now: "2026-10-11T19:00:00Z",
  }), false);
});

test("contact rejects normalized impossible calendars and malformed whole instants in every slot", () => {
  // what_bug_this_catches: RV9 F1 Date.parse normalizes February30 instead of refusing private contact.
  const valid = { revokedAt: null, lastPromisedLegAt: "2026-03-02T12:00:00Z", now: "2026-03-02T13:00:00Z" };
  for (const field of ["now", "lastPromisedLegAt", "revokedAt"] as const) {
    for (const invalid of ["2026-02-30T13:00:00Z", "2026-02-29T13:00:00Z", "2026-03-02T24:00:00Z", "2026-03-02T12:00:00+25:00", "2026-03-02garbage", "2026-03-02"]) {
      assert.equal(driverContactOpen({ ...valid, [field]: invalid }), false, `${field} ${invalid}`);
    }
  }
  assert.equal(driverContactOpen({ ...valid, now: "2026-03-02T13:00:00.000001Z", revokedAt: "2026-03-02T13:00:00.000002Z" }), true);
  assert.equal(driverContactOpen({ ...valid, now: "2026-03-02T13:00:00.000002Z", revokedAt: "2026-03-02T13:00:00.000002Z" }), false);
});

test("lifecycle helpers validate complete dates or instants before deriving a date", () => {
  // what_bug_this_catches: RV9 F2 accepting an arbitrary valid-looking10character prefix.
  for (const invalid of ["2026-10-10garbage", "2026-10-10T99:99:99Z", "2026-02-30T12:00:00Z", "2026-10-10T12:00:00Zjunk"]) {
    assert.throws(() => assistedReviewDates(invalid), RangeError);
    assert.throws(() => requestSelfDeletion("member", invalid), RangeError);
  }
  assert.throws(() => requestSelfDeletion("member", "2026-10-10"), RangeError);
  assert.deepEqual(assistedReviewDates("2028-02-28", { ...INITIAL_RETENTION, windows: INITIAL_RETENTION.windows.map(w =>
    w.id === "assisted-inactivity-warn" ? { ...w, days: 1 } : w.id === "assisted-inactivity-expire" ? { ...w, days: 2 } : w) }),
  { warnOn: "2028-02-29", expireOn: "2028-03-01" });
});

test("supplied config cannot carry invalid inactivity windows through reads or unrelated updates", () => {
  // what_bug_this_catches: RV9 F3 NaN/negative supplied warning or expiry-before-review producing an accepted plan.
  for (const days of [-1, 0, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1, 180, 190]) {
    const config = { ...INITIAL_RETENTION, windows: INITIAL_RETENTION.windows.map(w => w.id === "assisted-inactivity-warn" ? { ...w, days } : w) };
    assert.deepEqual(configureProvisional(config, "sms-bodies", 14, "2026-10-10"), { error: "invalid-window" });
    assert.throws(() => assistedReviewDates("2026-10-10", config), RangeError);
    assert.throws(() => requestSelfDeletion("member", "2026-10-10T12:00:00Z", config), RangeError);
  }
});
