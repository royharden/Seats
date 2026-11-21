import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCurrentRequestOperationData, type OperationSourceBinding,
  type SelectedRequestDataScope } from "../src/selected-request-data.ts";

const tenant = "10000000-0000-4000-8000-000000000001";
const occurrence = "10000000-0000-4000-8000-000000000002";
const request = "10000000-0000-4000-8000-000000000003";
const snapshot = "10000000-0000-4000-8000-000000000004";
const rider = "10000000-0000-4000-8000-000000000005";
const scope: SelectedRequestDataScope = {
  tenantId: tenant, occurrenceId: occurrence, occurrenceRevision: 4,
  requestId: request, requestVersion: 2, direction: "outbound",
  pickupSnapshotId: snapshot, riderIds: [rider],
};
const expected: OperationSourceBinding = {
  sourceRef: "src", revision: "3", qualification: "accepted-configuration",
};

function row(patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tenant_id: tenant, request_id: request, request_version: 2,
    revision: "3", source_ref: "src", qualification: "accepted-configuration",
    revoked_at: null, speaker_flag: true,
    effective_from: "2026-10-23T14:00:00Z", effective_to: "2026-10-23T16:00:00Z",
    database_now: "2026-10-23T15:00:00Z", standing_review_valid_until: null,
    ...patch,
  };
}

test("one current row returns the speaker flag, null review, and normalized bounds", () => {
  const parsed = parseCurrentRequestOperationData([row()], scope, expected);
  assert.ok(parsed);
  assert.equal(parsed.speakerFlag, true);
  assert.equal(parsed.standingReviewValidUntil, null);
  assert.deepEqual(parsed.bounds, {
    effectiveFrom: "2026-10-23T14:00:00.000Z",
    effectiveTo: "2026-10-23T16:00:00.000Z",
    observedAt: "2026-10-23T15:00:00.000Z",
  });
});

test("database_now equal to effective_from still returns", () => {
  const parsed = parseCurrentRequestOperationData([row({ database_now: "2026-10-23T14:00:00Z" })], scope, expected);
  assert.ok(parsed);
  assert.equal(parsed.bounds.observedAt, "2026-10-23T14:00:00.000Z");
});

test("standing_review_valid_until normalizes to microseconds-free UTC", () => {
  const parsed = parseCurrentRequestOperationData(
    [row({ standing_review_valid_until: "2026-10-23T15:30:00Z" })], scope, expected);
  assert.ok(parsed);
  assert.equal(parsed.standingReviewValidUntil, "2026-10-23T15:30:00.000Z");
});

test("two rows, qualification guess, a set revoked_at, database_now at effective_to, and not-a-time return null", () => {
  assert.equal(parseCurrentRequestOperationData([row(), row()], scope, expected), null);
  assert.equal(parseCurrentRequestOperationData([row({ qualification: "guess" })], scope, expected), null);
  assert.equal(parseCurrentRequestOperationData([row({ revoked_at: "2026-10-23T15:00:00Z" })], scope, expected), null);
  assert.equal(parseCurrentRequestOperationData([row({ database_now: "2026-10-23T16:00:00Z" })], scope, expected), null);
  assert.equal(parseCurrentRequestOperationData([row({ database_now: "not-a-time" })], scope, expected), null);
});
