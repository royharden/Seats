import assert from "node:assert/strict";
import { test } from "node:test";
import { replayed } from "../src/receipts.ts";

const commandId = "b5000000-0000-4000-8000-000000000099";
const requestId = "b5000000-0000-4000-8000-000000000006";

test("committed replay is already_applied and keeps the stored requestId", () => {
  const result = replayed({
    kind: "same",
    committedVersion: 4,
    result: { kind: "demand.request", family: "committed", requestId, occurrenceId: "occ-1" },
  }, commandId);
  assert.deepEqual(result, {
    family: "already_applied",
    commandId,
    requestId,
    occurrenceId: "occ-1",
    committedVersion: 4,
  });
});

test("stored refusal is returned unchanged and is not already_applied", () => {
  const stored = { kind: "demand.request", family: "forbidden", commandId: "stored-command", fact: "home_address" };
  const result = replayed({ kind: "same", committedVersion: 0, result: stored }, commandId);
  assert.deepEqual(result, { family: "forbidden", commandId: "stored-command", fact: "home_address" });
  assert.notEqual(result.family, "already_applied");
});

test("committed replay does not invent a requestId", () => {
  const result = replayed({
    kind: "same",
    committedVersion: 1,
    result: { kind: "demand.request", family: "committed" },
  }, commandId);
  assert.equal(result.family, "already_applied");
  assert.equal(Object.hasOwn(result, "requestId"), false);
});
