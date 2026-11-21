/**
 * Event command parsing. No database. Does not call preview or execute.
 * what_bug_this_catches: a duplicate audience accepted, or a cancel command
 * with an extra field treated as valid.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { EventInputError } from "./one-off-event.ts";
import { parseEventAudience, parseEventCommandPayload } from "./one-off-event-store.ts";

const A = "a5000000-0000-4000-8000-000000000001";
const B = "B5000000-0000-4000-8000-000000000002";

function inputError(run: () => unknown, message: string): boolean {
  try {
    run();
    return false;
  } catch (error) {
    return error instanceof EventInputError && error.message === message;
  }
}

test("parseEventAudience lowercases, sorts, and rejects duplicates and empty lists", () => {
  assert.deepEqual(parseEventAudience([B, A]), [A, B.toLowerCase()]);
  assert.equal(
    inputError(() => parseEventAudience([A, A.toUpperCase()]), "explicit approved-account audience required"),
    true,
  );
  assert.equal(inputError(() => parseEventAudience([]), "explicit approved-account audience required"), true);
});

test("null and publish are rejected before a payload is returned", () => {
  assert.equal(inputError(() => parseEventCommandPayload(null), "event command required"), true);
  assert.equal(inputError(() => parseEventCommandPayload({ action: "publish" }), "event action required"), true);
});

test("cancel accepts a uuid occurrence id and rejects a non-uuid", () => {
  assert.deepEqual(parseEventCommandPayload({ action: "cancel", occurrenceId: A }), {
    action: "cancel",
    occurrenceId: A,
  });
  assert.equal(
    inputError(() => parseEventCommandPayload({ action: "cancel", occurrenceId: "not-a-uuid" }), "event id required"),
    true,
  );
});

test("an extra cancel field and a bare create throw unexpected event command field", () => {
  assert.equal(
    inputError(
      () => parseEventCommandPayload({ action: "cancel", occurrenceId: A, extra: true }),
      "unexpected event command field",
    ),
    true,
  );
  assert.equal(
    inputError(() => parseEventCommandPayload({ action: "create" }), "unexpected event command field"),
    true,
  );
});
