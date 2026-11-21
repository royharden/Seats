import assert from "node:assert/strict";
import { test } from "node:test";
import { carriedRestraints, qualified, time } from "../src/stored-supply-data.ts";

const now = time("2026-10-23T15:00:00Z");
const tenantId = "10000000-0000-4000-8000-000000000001";
const offerId = "20000000-0000-4000-8000-000000000002";
const answeredAt = "2026-10-23T15:00:00Z";
const row = {
  revision: "3",
  source_ref: "src",
  qualification: "accepted-configuration",
  revoked_at: null,
  effective_from: "2026-10-23T14:00:00Z",
  effective_to: "2026-10-23T16:00:00Z",
};

test("qualified accepts the open accepted configuration and rejects the closed cases", () => {
  assert.equal(qualified(row, now, false), true);
  assert.equal(qualified(row, time("2026-10-23T16:00:00Z"), false), false);
  assert.equal(qualified({ ...row, revoked_at: "2026-10-23T15:00:00Z" }, now, false), false);
  assert.equal(qualified({ ...row, qualification: "guess" }, now, false), false);
  assert.equal(qualified({ ...row, recorded_at: "2026-10-23T15:30:00Z" }, now, true), false);
});

test("carried restraints return the booster for the matching offer and null for another offer", () => {
  const carried = {
    ...row,
    recorded_at: "2026-10-23T14:30:00Z",
    tenant_id: tenantId,
    offer_id: offerId,
    vehicle_revision: 4,
    offer_answered_at: answeredAt,
    provided_restraints: ["booster_seat"],
  };
  assert.deepEqual(carriedRestraints(carried, tenantId, offerId, 4, answeredAt, now), ["booster_seat"]);
  assert.equal(carriedRestraints(carried, tenantId, "30000000-0000-4000-8000-000000000099", 4, answeredAt, now), null);
});
