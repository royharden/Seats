import assert from "node:assert/strict";
import { test } from "node:test";
import { replayed } from "../src/receipts.ts";

const commandId = "b5000000-0000-4000-8000-000000000099";
const requestId = "b5000000-0000-4000-8000-000000000006";
const occurrenceId = "10000000-0000-4000-8000-000000000002";

test("a committed replay with occurrenceId and no requestId keeps occurrenceId only", () => {
  const result = replayed({
    kind: "same",
    committedVersion: 4,
    result: { kind: "demand.request", family: "committed", occurrenceId },
  }, commandId);
  assert.equal(result.family, "already_applied");
  assert.equal("occurrenceId" in result && result.occurrenceId, occurrenceId);
  assert.equal(Object.hasOwn(result, "requestId"), false);
});

test("a committed replay with requestId and no occurrenceId keeps requestId only", () => {
  const result = replayed({
    kind: "same",
    committedVersion: 4,
    result: { kind: "demand.request", family: "committed", requestId },
  }, commandId);
  assert.equal(result.family, "already_applied");
  assert.equal("requestId" in result && result.requestId, requestId);
  assert.equal(Object.hasOwn(result, "occurrenceId"), false);
});

test("stored kind is dropped and stored committedVersion does not replace the prior", () => {
  const result = replayed({
    kind: "same",
    committedVersion: 4,
    result: { kind: "demand.request", family: "committed", requestId, committedVersion: 9 },
  }, commandId);
  assert.equal(Object.hasOwn(result, "kind"), false);
  assert.equal(result.committedVersion, 4);
});

test("a refusal without commandId is returned without the caller commandId", () => {
  const result = replayed({
    kind: "same",
    committedVersion: 4,
    result: { kind: "demand.request", family: "forbidden" },
  }, commandId);
  assert.equal(result.family, "forbidden");
  assert.equal(Object.hasOwn(result, "commandId"), false);
});
