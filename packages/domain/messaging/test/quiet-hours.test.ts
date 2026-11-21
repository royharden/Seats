/** Ward-local quiet hours in America/New_York. No send and no database. */
import assert from "node:assert/strict";
import test from "node:test";
import { isQuiet, nextQuietOpening } from "../src/support.ts";

const zone = "America/New_York";

test("quiet hours open at 21:00 and close at 07:30 New York", () => {
  // what_bug_this_catches: 21:00 counted as open, or 07:30 still counted as quiet.
  assert.equal(isQuiet(new Date("2026-10-23T00:59:00Z"), zone), false);
  assert.equal(isQuiet(new Date("2026-10-23T01:00:00Z"), zone), true);
  assert.equal(isQuiet(new Date("2026-10-23T11:29:00Z"), zone), true);
  assert.equal(isQuiet(new Date("2026-10-23T11:30:00Z"), zone), false);
});

test("the next opening is 07:30 on the correct local day", () => {
  // what_bug_this_catches: 21:00 opening the same evening, or 07:30 moving to the next day.
  const opening = "2026-10-23T11:30:00.000Z";
  assert.equal(nextQuietOpening(new Date("2026-10-23T01:00:00Z"), zone).toISOString(), opening);
  assert.equal(nextQuietOpening(new Date("2026-10-23T11:29:00Z"), zone).toISOString(), opening);
  assert.equal(nextQuietOpening(new Date("2026-10-23T11:30:00Z"), zone).toISOString(), opening);
});
