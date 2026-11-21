/** Synthetic vendor key and callback edges. No network and no Twilio. */
import assert from "node:assert/strict";
import test from "node:test";
import { createContactToken, createSyntheticVendor, type CallbackPayload } from "../src/synthetic-vendor.ts";

const shortKey = new Uint8Array(31);
const key = new Uint8Array(32);
const hex64 = "a".repeat(64);

test("item 1 a 31-byte adapter key is refused", () => {
  // what_bug_this_catches: a short adapter key still creating a vendor.
  assert.throws(() => createSyntheticVendor(shortKey), { name: "Error", message: "Synthetic adapter key requires32bytes" });
});

test("item 2 a 31-byte contact-token key is refused", () => {
  // what_bug_this_catches: a short contact-token key still hashing phones.
  assert.throws(() => createContactToken(shortKey), { name: "Error", message: "Contact-token key requires32bytes" });
});

test("item 3 a 32-byte vendor rejects a bad signature, phone, and oversized body", () => {
  // what_bug_this_catches: a 1555 sender or a 4097-character body accepted as inbound.
  const vendor = createSyntheticVendor(key);
  assert.equal(vendor.label, "synthetic external SMS vendor");
  const inbound = { eventId: "event", receiverKey: "receiver", senderPhone: "+15550100000", body: "yes" };
  assert.equal(vendor.verify(inbound, "not-64-hex"), null);
  assert.equal(vendor.verify({ ...inbound, senderPhone: "1555" }, hex64), null);
  assert.equal(vendor.verify({ ...inbound, body: "x".repeat(4097) }, hex64), null);
});

test("item 4 queued and unparseable callbacks are null", () => {
  // what_bug_this_catches: a queued status or a broken provider time becoming a verified callback.
  const vendor = createSyntheticVendor(key);
  const callback = { eventId: "event", receiverKey: "receiver", sid: "sid", status: "delivered" as const, providerTime: "2026-10-23T16:00:00Z" };
  assert.equal(vendor.verifyCallback({ ...callback, status: "queued" as CallbackPayload["status"] }, hex64), null);
  assert.equal(vendor.verifyCallback({ ...callback, providerTime: "not-a-time" }, hex64), null);
});
