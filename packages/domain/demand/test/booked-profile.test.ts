import assert from "node:assert/strict";
import { test } from "node:test";
import { bookedPickupDigest, parseSelectedBookedRequestData,
  type SelectedRequestDataScope } from "../src/selected-request-data.ts";

const tenant = "10000000-0000-4000-8000-000000000001";
const occurrence = "10000000-0000-4000-8000-000000000002";
const request = "10000000-0000-4000-8000-000000000003";
const snapshot = "10000000-0000-4000-8000-000000000004";
const rider = "10000000-0000-4000-8000-000000000005";

function scope(patch: Partial<SelectedRequestDataScope> = {}): SelectedRequestDataScope {
  return {
    tenantId: tenant, occurrenceId: occurrence, occurrenceRevision: 4,
    requestId: request, requestVersion: 2, direction: "outbound",
    pickupSnapshotId: snapshot, riderIds: [rider], ...patch,
  };
}

function row(patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tenant_id: tenant, occurrence_id: occurrence, occurrence_revision: 4,
    request_id: request, request_version: 2, direction: "outbound",
    intent: "required", state: "assigned", rider_ids: [rider],
    pickup_snapshot_id: snapshot, snapshot_tenant_id: tenant, snapshot_id: snapshot,
    requested_by: rider, person_id: rider, address_line: "Fictional booked address",
    source: "profile", source_revision: 2, ...patch,
  };
}

test("profile revision 2 returns assigned and the booked digest; null, 0, and entered revision 2 return null", () => {
  const parsed = parseSelectedBookedRequestData([row()], scope());
  assert.ok(parsed);
  assert.equal(parsed.state, "assigned");
  assert.equal(parsed.snapshotDigest, bookedPickupDigest(parsed.booked));
  assert.equal(parseSelectedBookedRequestData([row({ source_revision: null })], scope()), null);
  assert.equal(parseSelectedBookedRequestData([row({ source_revision: 0 })], scope()), null);
  assert.equal(parseSelectedBookedRequestData([row({ source: "entered", source_revision: 2 })], scope()), null);
});

test("an empty rider list, occurrence revision 0, and an intent other than required return null", () => {
  assert.equal(parseSelectedBookedRequestData([row({ rider_ids: [] })], scope()), null);
  assert.equal(parseSelectedBookedRequestData([row()], scope({ occurrenceRevision: 0 })), null);
  assert.equal(parseSelectedBookedRequestData([row({ intent: "optional" })], scope()), null);
});

test("direction return with a matching return row returns unmet", () => {
  const parsed = parseSelectedBookedRequestData(
    [row({ direction: "return", state: "unmet" })], scope({ direction: "return" }));
  assert.ok(parsed);
  assert.equal(parsed.state, "unmet");
  assert.equal(parsed.direction, "return");
});
