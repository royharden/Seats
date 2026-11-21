/** Creation/preparation only. No request, submit window or adapter timer is opened. */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { createLocalHttpProvider } from "../src/local-http-provider.ts";

for (const timeoutMs of [1, 30000] as const) {
  test(`literal ${timeoutMs}ms timeout admits creation and preparation without requests`, () => {
    // what_bug_this_catches: excluding the valid minimum or maximum configuration endpoint.
    assert.equal(typeof timeoutMs, "number");
    assert.equal(Number.isInteger(timeoutMs), true);
    const origin = "http://127.0.0.1:20234", endpoint = origin + "/messages"; // Never used as a request destination.
    const key = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
    const keyBefore = Buffer.from(key);
    const options = { environment: "test" as const, sinkUrl: origin, timeoutMs,
      witnessKeyId: "synthetic-timeout-boundary", witnessKey: key };
    const optionsBefore = structuredClone(options);
    const message = { clientRef: "10000000-0000-4000-8000-000000000001", to: "+12025550123", body: "Synthetic timeout config" };
    const messageBefore = structuredClone(message);
    const expected = { version: "v1", keyId: options.witnessKeyId, mac: createHmac("sha256", keyBefore)
      .update(JSON.stringify(["Seats/local-sink/v1", endpoint, message.clientRef, message.to, message.body])).digest("hex") };
    const originalFetch = globalThis.fetch;
    let requestInvocations = 0;
    try {
      globalThis.fetch = (() => { requestInvocations++; throw new Error("all requests forbidden in config admission test"); }) as typeof fetch;
      let provider: ReturnType<typeof createLocalHttpProvider> | undefined;
      assert.doesNotThrow(() => { provider = createLocalHttpProvider(options); },
        `literal ${timeoutMs}ms timeout must be admitted at provider creation`);
      assert.deepEqual(provider!.prepareSubmission!(message), expected,
        "public preparation matches independent original-context HMAC and witness metadata");
      assert.equal(requestInvocations, 0, "creation and preparation issue zero GET/POST or other requests");
    } finally {
      globalThis.fetch = originalFetch;
      assert.equal(globalThis.fetch, originalFetch, "original fetch restored on every outcome");
      assert.equal(requestInvocations, 0, "even failed admission never invokes a request");
      assert.deepEqual(Buffer.from(key), keyBefore, "caller key bytes unchanged");
      assert.deepEqual(options, optionsBefore, "original options unchanged");
      assert.deepEqual(message, messageBefore, "original preparation input unchanged");
    }
  });
}
