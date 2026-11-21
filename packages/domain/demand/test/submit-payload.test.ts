import assert from "node:assert/strict";
import { test } from "node:test";
import { DemandPayloadError } from "../src/results.ts";
import { parsePayload } from "../src/submit.ts";

const occurrenceId = "a5000000-0000-4000-8000-000000000001";
const riderId = "b5000000-0000-4000-8000-000000000002";

const profile = {
  occurrence_id: occurrenceId,
  rider_ids: [riderId],
  outbound: "required" as const,
  return: "declined" as const,
  pickup: { source: "profile" as const },
};

function rejects(value: unknown, message?: string): void {
  assert.throws(() => parsePayload(value), (error: unknown) => {
    assert.ok(error instanceof DemandPayloadError);
    if (message) assert.equal(error.message, message);
    return true;
  });
}

test("a profile payload returns the same object", () => {
  assert.deepEqual(parsePayload(profile), profile);
});

test("the same rider twice is rejected with the exact once message", () => {
  rejects({ ...profile, rider_ids: [riderId, riderId] },
    "invalid demand payload: rider_ids: each rider is named once");
});

test("two declined legs are rejected with the exact leg message", () => {
  rejects({ ...profile, outbound: "declined", return: "declined" },
    "invalid demand payload: legs: at least one leg is required");
});

test("an entered address is trimmed, and an empty rider list is rejected", () => {
  const parsed = parsePayload({
    ...profile,
    pickup: { source: "entered", address_line: "  12 Oak  " },
  });
  assert.equal(parsed.pickup.source, "entered");
  if (parsed.pickup.source === "entered") assert.equal(parsed.pickup.address_line, "12 Oak");
  rejects({ ...profile, rider_ids: [] });
});
