/**
 * Calendar dates for profile age. No database.
 * what_bug_this_catches: a birthday counted a day early, an impossible date
 * accepted, or a New York instant assigned to the wrong local date.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { ageOn, assertIsoDate, localDate } from "../src/dates.ts";

test("a birthday on the asked date counts, and the day before is one year younger", () => {
  assert.equal(ageOn("2008-10-11", "2026-10-11"), 18);
  assert.equal(ageOn("2008-10-11", "2026-10-10"), 17);
});

test("an 18th birthday on the occurrence date is 18", () => {
  assert.equal(ageOn("2008-10-23", "2026-10-23"), 18);
});

test("assertIsoDate throws on 2026-02-31", () => {
  assert.throws(() => assertIsoDate("2026-02-31"), /not a calendar date: 2026-02-31/);
});

test("America/New_York midnight maps the UTC instant to the local date", () => {
  assert.equal(localDate(new Date("2026-10-23T03:30:00Z"), "America/New_York"), "2026-10-22");
  assert.equal(localDate(new Date("2026-10-23T04:00:00Z"), "America/New_York"), "2026-10-23");
});
