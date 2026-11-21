/** Synthetic captured-configuration evidence only; no listener or real fetch. */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { hrtime } from "node:process";
import test from "node:test";
import { createLocalHttpProvider, type LocalHttpProvider, type LocalHttpProviderOptions } from "../src/local-http-provider.ts";

const origin = "http://127.0.0.1:20234"; // Never bound; the fake owns every request.
const endpoint = origin + "/messages";
const key = new Uint8Array(32).fill(7);
const message = { clientRef: "10000000-0000-4000-8000-000000000001", to: "+12025550123", body: "Synthetic captured config" };
const sid = "20000000-0000-4000-8000-000000000002";
const initialOptions = () => ({ environment: "test" as const, sinkUrl: origin, timeoutMs: 2000,
  witnessKeyId: "synthetic-config", witnessKey: key });
type Call = { endpoint: string; method: string | undefined; body: unknown };

async function withFake(options: LocalHttpProviderOptions,
  run: (provider: LocalHttpProvider, calls: Call[]) => Promise<void>): Promise<void> {
  const original = globalThis.fetch, calls: Call[] = [];
  try {
    globalThis.fetch = (async (input: unknown, init: RequestInit = {}) => {
      calls.push({ endpoint: String(input), method: init.method,
        body: typeof init.body === "string" ? JSON.parse(init.body) : null });
      return new Response(JSON.stringify({ delivery: "mock", id: sid }), { status: 201 });
    }) as typeof fetch;
    const provider = createLocalHttpProvider(options);
    globalThis.fetch = (() => { throw new Error("uncaptured fetch forbidden in config test"); }) as typeof fetch;
    await run(provider, calls);
  } finally { globalThis.fetch = original; }
  assert.equal(globalThis.fetch, original, "original fetch restored");
}

async function bounded<T>(pending: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("synthetic config operation did not settle within 5s")), 5000);
    })]);
  } finally { clearTimeout(timer); }
}

test("caller options mutation preserves the validated endpoint, key ID and witnessed fake POST", async () => {
  // what_bug_this_catches: later caller options reads redirecting requests or changing an already captured witness context.
  const options = initialOptions();
  const expected = { version: "v1", keyId: "synthetic-config", mac: createHmac("sha256", key)
    .update(JSON.stringify(["Seats/local-sink/v1", endpoint, message.clientRef, message.to, message.body])).digest("hex") };
  await withFake(options, async (provider, calls) => {
    const originalWitness = provider.prepareSubmission!(message)!;
    assert.deepEqual(originalWitness, expected, "independent original-context HMAC oracle");
    options.sinkUrl = "https://outside.invalid/changed?forward=true";
    options.witnessKeyId = "mutated-key-id";
    options.timeoutMs = 30000;
    assert.equal(options.sinkUrl, "https://outside.invalid/changed?forward=true");
    assert.equal(options.witnessKeyId, "mutated-key-id");
    assert.equal(options.timeoutMs, 30000, "actual caller container mutated after creation");
    assert.deepEqual(provider.prepareSubmission!(message), expected, "future witness retains captured endpoint and key ID");
    const window = provider.openSubmitWindow();
    try {
      assert.deepEqual(await bounded(window.submit({ ...message, witness: originalWitness })), { kind: "accepted", sid });
      assert.equal(await bounded(window.submit({ ...message, witness: originalWitness })), null);
      assert.deepEqual(calls, [{ endpoint, method: "POST",
        body: { ...message, channel: "sms", delivery: "mock", witness: expected } }],
        "one fake POST uses original validated endpoint and witness, never mutated external URL");
    } finally { window.close(); }
  });
});

test("extending caller timeout before opening a window cannot extend its captured deadline", async () => {
  // what_bug_this_catches: opening a later window from mutable options rather than the validated timeout snapshot.
  const options = { ...initialOptions(), timeoutMs: 30 };
  await withFake(options, async (provider, calls) => {
    options.timeoutMs = 30000;
    assert.equal(options.timeoutMs, 30000, "caller extends timeout before opening new window");
    const window = provider.openSubmitWindow(), witness = provider.prepareSubmission!(message)!;
    try {
      const resumeAt = hrtime.bigint() + 150_000_000n;
      while (hrtime.bigint() < resumeAt) { /* Native elapsed time beyond original 30ms, not an upper-bound race. */ }
      assert.equal(await bounded(window.submit({ ...message, witness })), null,
        "original short timeout still denies delayed dispatch");
      assert.equal(await bounded(window.submit({ ...message, witness })), null, "expired window remains consumed");
      assert.equal(calls.length, 0, "no POST after original deadline despite extended caller timeout");
    } finally { window.close(); }
  });
});
