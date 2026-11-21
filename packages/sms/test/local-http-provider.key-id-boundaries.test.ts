/** Three literal key-ID length boundaries for the synthetic adapter, no key store or real fetch. */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { createLocalHttpProvider } from "../src/local-http-provider.ts";

const cases = [
  { length: 99, keyId: "012345678901234567890123456789012345678901234567890123456789012345678901234567890123456789012345678", admitted: true },
  { length: 100, keyId: "0123456789012345678901234567890123456789012345678901234567890123456789012345678901234567890123456789", admitted: true },
  { length: 101, keyId: "01234567890123456789012345678901234567890123456789012345678901234567890123456789012345678901234567890", admitted: false },
];

for (const item of cases) {
  test(`literal ${item.length}-character key ID ${item.admitted ? "is admitted" : "is refused at creation"}`, async () => {
    // what_bug_this_catches: off-by-one configuration acceptance or truncating a valid witness key identifier.
    assert.equal(item.keyId.length, item.length, "literal key-ID character count");
    assert.equal(Buffer.byteLength(item.keyId, "utf8"), item.length, "numeric ASCII literal byte count agrees");
    assert.match(item.keyId, /^[0-9]+$/, "all characters are otherwise valid configuration characters");
    const origin = "http://127.0.0.1:20234", endpoint = origin + "/messages"; // Fake literal, never bound.
    const key = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
    const keyBefore = Buffer.from(key);
    const options = { environment: "test" as const, sinkUrl: origin, timeoutMs: 2000,
      witnessKeyId: item.keyId, witnessKey: key };
    const optionsBefore = structuredClone(options);
    const message = { clientRef: "10000000-0000-4000-8000-000000000001", to: "+12025550123", body: "Synthetic key-ID boundary" };
    const messageBefore = structuredClone(message);
    const sid = "20000000-0000-4000-8000-000000000002";
    const calls: { endpoint: string; method: string | undefined; body: unknown }[] = [];
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async (input: unknown, init: RequestInit = {}) => {
        calls.push({ endpoint: String(input), method: init.method,
          body: typeof init.body === "string" ? JSON.parse(init.body) : null });
        return new Response(JSON.stringify({ delivery: "mock", id: sid }), { status: 201 });
      }) as typeof fetch;
      if (!item.admitted) {
        assert.throws(() => createLocalHttpProvider(options), { message: "Local synthetic provider configuration unavailable" },
          "101-character key ID must be refused at provider creation");
        assert.deepEqual(calls, [], "creation refusal issues no GET or POST");
      } else {
        const provider = createLocalHttpProvider(options);
        globalThis.fetch = (() => { throw new Error("uncaptured fetch forbidden in key-ID boundary test"); }) as typeof fetch;
        const expected = { version: "v1", keyId: item.keyId, mac: createHmac("sha256", keyBefore)
          .update(JSON.stringify(["Seats/local-sink/v1", endpoint, message.clientRef, message.to, message.body])).digest("hex") };
        const witness = provider.prepareSubmission!(message)!;
        assert.deepEqual(witness, expected, "independent HMAC/original context preserves the entire literal key ID");
        assert.deepEqual(await provider.submit({ ...message, witness }), { kind: "accepted", sid });
        assert.deepEqual(calls, [{ endpoint, method: "POST", body: { ...message, channel: "sms", delivery: "mock", witness: expected } }],
          "one fake POST binds exact endpoint, body and complete key ID witness");
      }
    } finally {
      globalThis.fetch = originalFetch;
      assert.equal(globalThis.fetch, originalFetch, "global fetch restored on success or assertion failure");
      assert.deepEqual(Buffer.from(key), keyBefore, "caller key bytes remain unchanged");
      assert.deepEqual(options, optionsBefore, "original caller configuration remains unchanged");
      assert.deepEqual(message, messageBefore, "original submission input remains unchanged");
    }
  });
}
