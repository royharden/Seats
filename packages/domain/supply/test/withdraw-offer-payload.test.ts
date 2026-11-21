import assert from "node:assert/strict";
import { test } from "node:test";
import { withdrawOfferPayload } from "../src/offers.ts";

const occurrenceId = "00000000-0000-4000-8000-000000000001";
const offerId = "00000000-0000-4000-8000-000000000002";

test("a withdraw payload accepts two ids and lowercases hex", () => {
  assert.deepEqual(withdrawOfferPayload.parse({ occurrence_id: occurrenceId, offer_id: offerId }),
    { occurrence_id: occurrenceId, offer_id: offerId });
  assert.deepEqual(withdrawOfferPayload.parse({
    occurrence_id: occurrenceId.toUpperCase(), offer_id: offerId.toUpperCase(),
  }), { occurrence_id: occurrenceId, offer_id: offerId });
});

test("a withdraw payload rejects a missing offer, a non-uuid, and an extra key", () => {
  assert.equal(withdrawOfferPayload.safeParse({ occurrence_id: occurrenceId }).success, false);
  assert.equal(withdrawOfferPayload.safeParse({ occurrence_id: occurrenceId, offer_id: "not-a-uuid" }).success, false);
  assert.equal(withdrawOfferPayload.safeParse({ occurrence_id: occurrenceId, offer_id: offerId, extra: true }).success, false);
});
