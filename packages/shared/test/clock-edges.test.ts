// Fixture clock and database timestamp edges. Opens no database connection.
import assert from "node:assert/strict";
import test from "node:test";
import { fixedClock } from "../src/clock.ts";
import { databaseTimestampISO, databaseTimestampMicros } from "../src/database-clock.ts";

test("fixedClock returns the pinned instant from a new Date each call", () => {
  const clock = fixedClock("2026-10-23T17:00:00.000Z");
  const first = clock.now();
  const second = clock.now();
  assert.equal(first.toISOString(), "2026-10-23T17:00:00.000Z");
  assert.equal(second.getTime(), first.getTime());
  assert.notEqual(first, second);
});

test("fixedClock rejects not-a-clock", () => {
  assert.throws(
    () => fixedClock("not-a-clock"),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, "Invalid fixture clock: not-a-clock");
      return true;
    },
  );
});

test("databaseTimestampMicros refuses null, a number, and month 13", () => {
  assert.equal(databaseTimestampMicros(null), null);
  assert.equal(databaseTimestampMicros(1), null);
  assert.equal(databaseTimestampMicros("2026-13-01T00:00:00Z"), null);
});

test("databaseTimestampISO keeps millisecond zeros", () => {
  assert.equal(databaseTimestampISO("2026-10-15T23:59:59Z"), "2026-10-15T23:59:59.000Z");
});
