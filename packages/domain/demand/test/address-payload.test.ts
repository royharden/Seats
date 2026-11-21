/**
 * Payload checks for an address change. No database.
 * what_bug_this_catches: a blank address, a repeated Sunday, or a non-boolean
 * old_usable value reaching a route that would open a database.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkAddressPayload } from "../src/address.ts";
import { DemandPayloadError } from "../src/results.ts";

const requestId = "00000000-0000-4000-8000-000000000001";

test("save accepts address_line 12 Main St", () => {
  assert.doesNotThrow(() => checkAddressPayload.save({ address_line: "12 Main St" }));
});

test("save rejects a blank string", () => {
  assert.throws(() => checkAddressPayload.save({ address_line: "" }), DemandPayloadError);
});

test("save rejects a whitespace-only string", () => {
  assert.throws(() => checkAddressPayload.save({ address_line: "   " }), DemandPayloadError);
});

test("save rejects an extra key", () => {
  assert.throws(() => checkAddressPayload.save({ address_line: "12 Main St", note: "extra" }), DemandPayloadError);
});

test("apply accepts one request id", () => {
  assert.doesNotThrow(() => checkAddressPayload.apply({ request_ids: [requestId] }));
});

test("apply rejects an empty list", () => {
  assert.throws(() => checkAddressPayload.apply({ request_ids: [] }), DemandPayloadError);
});

test("apply rejects the same id twice and names each Sunday once", () => {
  assert.throws(
    () => checkAddressPayload.apply({ request_ids: [requestId, requestId] }),
    (caught: unknown) => {
      assert.ok(caught instanceof DemandPayloadError);
      const phrase = "each Sunday once";
      assert.equal(caught.message.includes(phrase), true);
      assert.equal(caught.message.split(phrase).length - 1, 1);
      return true;
    },
  );
});

test("publishedChange accepts the request id and old_usable true", () => {
  assert.doesNotThrow(() => checkAddressPayload.publishedChange({ request_id: requestId, old_usable: true }));
});

test("publishedChange rejects old_usable yes", () => {
  assert.throws(
    () => checkAddressPayload.publishedChange({ request_id: requestId, old_usable: "yes" }),
    DemandPayloadError,
  );
});
