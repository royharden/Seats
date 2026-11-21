/** Synthetic in-memory transport only. This file never opens a listener or uses real fetch. */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { createLocalHttpProvider } from "../src/local-http-provider.ts";

test("provider snapshots caller-owned witness key before later array mutation", async () => {
  // what_bug_this_catches: retaining caller-backed key bytes changes future witnesses and refuses
  // an already prepared submission after an unrelated caller mutation.
  const origin = "http://127.0.0.1:20234"; // Literal fake destination, never bound.
  const endpoint = origin + "/messages";
  const callerKey = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
  const originalKey = Buffer.from(callerKey);
  const message = { clientRef: "10000000-0000-4000-8000-000000000001", to: "+12025550123", body: "Synthetic key snapshot proof" };
  const sid = "20000000-0000-4000-8000-000000000002";
  const payload = JSON.stringify(["Seats/local-sink/v1", endpoint, message.clientRef, message.to, message.body]);
  const originalWitness = { version: "v1" as const, keyId: "synthetic-snapshot",
    mac: createHmac("sha256", originalKey).update(payload).digest("hex") };
  const calls: { endpoint: string; method: string | undefined; body: unknown }[] = [];
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async (input: unknown, init: RequestInit = {}) => {
      calls.push({ endpoint: String(input), method: init.method,
        body: typeof init.body === "string" ? JSON.parse(init.body) : null });
      return new Response(JSON.stringify({ delivery: "mock", id: sid }), {
        status: 201, headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const provider = createLocalHttpProvider({ environment: "test", sinkUrl: origin, timeoutMs: 2000,
      witnessKeyId: originalWitness.keyId, witnessKey: callerKey });
    globalThis.fetch = (() => { throw new Error("uncaptured fetch forbidden in snapshot test"); }) as typeof fetch;
    const prepared = provider.prepareSubmission!(message)!;
    assert.deepEqual(prepared, originalWitness, "independent HMAC agrees before mutation");
    callerKey.fill(99); // Actual stimulus: mutate the same array passed into provider creation.
    assert.notDeepEqual(Buffer.from(callerKey), originalKey, "caller key bytes really changed");
    assert.notEqual(createHmac("sha256", callerKey).update(payload).digest("hex"), originalWitness.mac,
      "mutated caller key would produce a different witness");
    assert.deepEqual(provider.prepareSubmission!(message), originalWitness,
      "later witness must retain the original key snapshot");
    assert.deepEqual(await provider.submit({ ...message, witness: prepared }), { kind: "accepted", sid },
      "original-witness submission still succeeds after caller mutation");
    assert.deepEqual(calls, [{ endpoint, method: "POST",
      body: { ...message, channel: "sms", delivery: "mock", witness: originalWitness } }],
      "exactly one fake POST uses the original witnessed content");
  } finally { globalThis.fetch = originalFetch; }
  assert.equal(globalThis.fetch, originalFetch, "original fetch restored");
});
