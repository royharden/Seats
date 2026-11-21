/** History date helpers. No database. */
import assert from "node:assert/strict";
import test from "node:test";
import { historyDate, historyWindow, isSunday, recentSundaySet, retainedPickup, retainedSunday } from "./window.ts";

test("historyDate keeps a calendar date and resolves zoned instants", () => {
  // what_bug_this_catches: a New York evening before midnight counted as the next calendar day.
  assert.equal(historyDate("2026-10-23"), "2026-10-23");
  assert.equal(historyDate("2026-10-23T01:00:00Z"), "2026-10-22");
  assert.equal(historyDate("2026-10-23T11:30:00Z"), "2026-10-23");
  assert.equal(historyDate("not-a-date"), null);
  assert.equal(historyDate("2026-10-23T11:30:00"), null);
});

test("isSunday accepts only real Sundays", () => {
  // what_bug_this_catches: a Friday or an impossible date treated as a meeting Sunday.
  assert.equal(isSunday("2026-10-25"), true);
  assert.equal(isSunday("2026-10-23"), false);
  assert.equal(isSunday("2026-02-30"), false);
});

test("recentSundaySet dedupes, orders newest first, and limits the default page", () => {
  // what_bug_this_catches: a repeated Sunday or an older Sunday appearing ahead of a newer one.
  const rows = ["2026-08-02", "2026-08-09", "2026-08-16", "2026-08-23", "2026-08-30", "2026-09-06", "2026-09-13", "2026-09-20", "2026-09-27", "2026-10-04", "2026-10-04"]
    .map((sunday) => ({ sunday }));
  const page = [...recentSundaySet(rows)];
  assert.equal(page.length, 8);
  assert.deepEqual(page, ["2026-10-04", "2026-09-27", "2026-09-20", "2026-09-13", "2026-09-06", "2026-08-30", "2026-08-23", "2026-08-16"]);
  assert.equal(recentSundaySet(rows, true).size, 10);
});

test("pickup retention can keep a non-Sunday that weekly history rejects", () => {
  // what_bug_this_catches: a weekday pickup dropped because it is not a Sunday, or a weekday kept as a weekly row.
  const viewed = historyWindow("2026-10-23");
  assert.ok(viewed);
  assert.equal(retainedPickup("2026-10-22", viewed), true);
  assert.equal(retainedSunday("2026-10-22", viewed), false);
});
