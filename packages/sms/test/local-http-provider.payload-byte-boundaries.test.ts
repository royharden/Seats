/** Local synthetic adapter byte limit, not a general SMS policy. No real transport. */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { createLocalHttpProvider } from "../src/local-http-provider.ts";

const endpoint = "http://127.0.0.1:20234/messages"; // Fake literal, never bound.
const key = new Uint8Array(32).fill(7);
const clientRef = "10000000-0000-4000-8000-000000000001";
const sid = "20000000-0000-4000-8000-000000000002";
const cases = [
  { name: "ASCII below 16000 bytes", body: "a".repeat(15999), bytes: 15999, units: 15999, points: 15999, admitted: true },
  { name: "ASCII exact 16000 bytes", body: "a".repeat(16000), bytes: 16000, units: 16000, points: 16000, admitted: true },
  { name: "ASCII above 16000 bytes", body: "a".repeat(16001), bytes: 16001, units: 16001, points: 16001, admitted: false },
  { name: "two-byte multibyte exact 16000 bytes", body: "\u00e9".repeat(8000), bytes: 16000, units: 8000, points: 8000, admitted: true },
  { name: "two-byte multibyte over 16000 bytes", body: "\u00e9".repeat(8001), bytes: 16002, units: 8001, points: 8001, admitted: false },
  { name: "four-byte multibyte exact 16000 bytes", body: "\u{1f600}".repeat(4000), bytes: 16000, units: 8000, points: 4000, admitted: true },
  { name: "four-byte multibyte over 16000 bytes", body: "\u{1f600}".repeat(4001), bytes: 16004, units: 8002, points: 4001, admitted: false },
  { name: "useful nonempty one-byte control", body: "x", bytes: 1, units: 1, points: 1, admitted: true },
];

for (const item of cases) {
  test(item.name, async t => {
    // what_bug_this_catches: treating UTF-16 length as bytes, rejecting exact limits, or changing witnessed body content.
    let assertions = 0;
    const equal = (actual: unknown, expected: unknown, label: string) => {
      assertions++; assert.equal(actual, expected, label);
    };
    const deep = (actual: unknown, expected: unknown, label: string) => {
      assertions++; assert.deepEqual(actual, expected, label);
    };
    equal(Buffer.byteLength(item.body, "utf8"), item.bytes, "explicit UTF-8 byte arithmetic");
    equal(item.body.length, item.units, "explicit UTF-16 code-unit arithmetic");
    equal(Array.from(item.body).length, item.points, "explicit Unicode code-point arithmetic");
    const message = { clientRef, to: "+12025550123", body: item.body };
    const witness = { version: "v1" as const, keyId: "synthetic-bytes", mac: createHmac("sha256", key)
      .update(JSON.stringify(["Seats/local-sink/v1", endpoint, clientRef, message.to, item.body])).digest("hex") };
    const calls: { endpoint: string; method: string | undefined; body: unknown }[] = [];
    const original = globalThis.fetch;
    try {
      globalThis.fetch = (async (input: unknown, init: RequestInit = {}) => {
        calls.push({ endpoint: String(input), method: init.method,
          body: typeof init.body === "string" ? JSON.parse(init.body) : null });
        return new Response(JSON.stringify({ delivery: "mock", id: sid }), { status: 201 });
      }) as typeof fetch;
      const provider = createLocalHttpProvider({ environment: "test", sinkUrl: "http://127.0.0.1:20234",
        timeoutMs: 2000, witnessKeyId: witness.keyId, witnessKey: key });
      globalThis.fetch = (() => { throw new Error("uncaptured fetch forbidden in byte-boundary test"); }) as typeof fetch;
      if (item.admitted) {
        deep(provider.prepareSubmission!(message), witness, "witness binds the independently encoded exact body");
        deep(await provider.submit({ ...message, witness }), { kind: "accepted", sid }, "admitted body succeeds");
        deep(calls, [{ endpoint, method: "POST", body: { ...message, channel: "sms", delivery: "mock", witness } }],
          "one fake POST preserves exact complete body and matching witness");
      } else {
        assertions++;
        assert.throws(() => provider.prepareSubmission!(message), { message: "Local synthetic request unavailable" },
          "over-limit UTF-8 body must be rejected by prepareSubmission");
        assertions++;
        await assert.rejects(provider.submit({ ...message, witness }), { message: "Local synthetic request unavailable" },
          "over-limit body submit rejects before any request, even with matching independently computed witness");
        equal(calls.length, 0, "over-limit body never POSTs");
      }
    } finally {
      globalThis.fetch = original;
      equal(globalThis.fetch, original, "original fetch restored");
      t.diagnostic(`assertions=${assertions}; bytes=${item.bytes}; codeUnits=${item.units}; codePoints=${item.points}; fakePOSTs=${calls.length}`);
    }
  });
}
