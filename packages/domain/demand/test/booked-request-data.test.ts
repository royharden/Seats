import assert from "node:assert/strict";
import { test } from "node:test";
import { bookedPickupDigest, parseSelectedBookedRequestData,
  type SelectedRequestDataScope } from "../src/selected-request-data.ts";

const tenant = "10000000-0000-4000-8000-000000000001";
const occurrence = "10000000-0000-4000-8000-000000000002";
const request = "10000000-0000-4000-8000-000000000003";
const snapshot = "10000000-0000-4000-8000-000000000004";
const rider = "10000000-0000-4000-8000-000000000005";
const other = "10000000-0000-4000-8000-000000000099";

const scope: SelectedRequestDataScope = {
  tenantId: tenant, occurrenceId: occurrence, occurrenceRevision: 4,
  requestId: request, requestVersion: 2, direction: "outbound",
  pickupSnapshotId: snapshot, riderIds: [rider],
};

function row(state: string): Record<string, unknown> {
  return {
    tenant_id: tenant, occurrence_id: occurrence, occurrence_revision: 4,
    request_id: request, request_version: 2, direction: "outbound",
    intent: "required", state, rider_ids: [rider],
    pickup_snapshot_id: snapshot, snapshot_tenant_id: tenant, snapshot_id: snapshot,
    requested_by: rider, person_id: rider, address_line: "Fictional booked address",
    source: "entered", source_revision: null,
  };
}

test("one assigned row returns that state, the rider ids, and the booked pickup digest", () => {
  const parsed = parseSelectedBookedRequestData([row("assigned")], scope);
  assert.ok(parsed);
  assert.equal(parsed.state, "assigned");
  assert.deepEqual(parsed.riderIds, [rider]);
  assert.equal(parsed.snapshotDigest, bookedPickupDigest(parsed.booked));
});

test("unmet is returned as unmet", () => {
  const parsed = parseSelectedBookedRequestData([row("unmet")], scope);
  assert.ok(parsed);
  assert.equal(parsed.state, "unmet");
});

test("confirmed returns null", () => {
  assert.equal(parseSelectedBookedRequestData([row("confirmed")], scope), null);
});

test("two rows return null", () => {
  assert.equal(parseSelectedBookedRequestData([row("assigned"), row("assigned")], scope), null);
});

test("a tenant mismatch returns null", () => {
  assert.equal(parseSelectedBookedRequestData([{ ...row("assigned"), tenant_id: other }], scope), null);
});
