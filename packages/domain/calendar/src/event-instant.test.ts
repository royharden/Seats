/**
 * Canonical event instants. No database. Does not call previewOneOffEvent.
 * what_bug_this_catches: an offset instant or a missing millisecond field
 * accepted as a canonical UTC instant.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { EventInputError, eventInstant } from "./one-off-event.ts";

const canonical = "2026-10-23T17:00:00.000Z";

function inputError(value: string): boolean {
  try {
    eventInstant(value);
    return false;
  } catch (error) {
    return error instanceof EventInputError && error.message === "canonical UTC instant required";
  }
}

test("a canonical UTC instant equals Date.parse and is finite", () => {
  const time = eventInstant(canonical);
  assert.equal(time, Date.parse(canonical));
  assert.equal(Number.isFinite(time), true);
});

test("a UTC instant without milliseconds throws EventInputError", () => {
  assert.equal(inputError("2026-10-23T17:00:00Z"), true);
});

test("an offset instant throws EventInputError", () => {
  assert.equal(inputError("2026-10-23T13:00:00.000-04:00"), true);
});

test("a non-date and an empty string throw EventInputError", () => {
  assert.equal(inputError("not-a-date"), true);
  assert.equal(inputError(""), true);
});
