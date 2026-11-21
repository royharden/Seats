import assert from "node:assert/strict";
import { test } from "node:test";
import { localDateKey, localTimeKey, parseLocalTime } from "./store.ts";

test("midnight is hour 0 and minute 0", () => {
  assert.deepEqual(parseLocalTime("00:00"), { hour: 0, minute: 0 });
});

test("23:59 is hour 23 and minute 59", () => {
  assert.deepEqual(parseLocalTime("23:59"), { hour: 23, minute: 59 });
});

test("23:60 and an empty string throw the exact invalid local time messages", () => {
  assert.throws(() => parseLocalTime("23:60"), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, "invalid local time 23:60");
    return true;
  });
  assert.throws(() => parseLocalTime(""), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, "invalid local time ");
    return true;
  });
});

test("local keys pad a small time and a small date", () => {
  assert.equal(localTimeKey({ hour: 0, minute: 5 }), "00:05");
  assert.equal(localDateKey({ year: 2026, month: 1, day: 2 }), "2026-01-02");
});
