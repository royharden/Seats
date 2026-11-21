/** Seven synthetic recovery cases. No listener, actual HTTP or credential store. */
import assert from "node:assert/strict";
import test from "node:test";
import { createLocalHttpProvider } from "../src/local-http-provider.ts";

const endpoint = "http://127.0.0.1:20234/messages"; // Fake-only literal, never bound.
const sid = "20000000-0000-4000-8000-000000000002";
const malformedSid = "30000000-0000-4000-8000-000000000003";
type Failure = "empty body" | "bad E164" | "oversized UTF8 body";
type Order = "malformed-first" | "malformed-last";

async function observe(failure?: Failure, order?: Order): Promise<void> {
  const originalFetch = globalThis.fetch;
  const message = { clientRef: "10000000-0000-4000-8000-000000000001", to: "+12025550123", body: "Synthetic recovery content" };
  const messageBefore = structuredClone(message);
  const calls: { endpoint: string; method: string | undefined; body: BodyInit | null | undefined }[] = [];
  const servedOrders: string[][] = [];
  let observations: { id: string; delivery: string; message: Record<string, unknown> }[] = [];
  try {
    globalThis.fetch = (async (input: unknown, init: RequestInit = {}) => {
      calls.push({ endpoint: String(input), method: init.method, body: init.body });
      servedOrders.push(observations.map(row => row.id));
      return new Response(JSON.stringify({ delivery: "mock", messages: observations }), { status: 200 });
    }) as typeof fetch;
    const provider = createLocalHttpProvider({ environment: "test", sinkUrl: "http://127.0.0.1:20234",
      timeoutMs: 2000, witnessKeyId: "synthetic-content", witnessKey: new Uint8Array(32).fill(7) });
    globalThis.fetch = (() => { throw new Error("uncaptured fetch forbidden in malformed recovery test"); }) as typeof fetch;
    const witness = provider.prepareSubmission!(message)!; // Actual public preparation API, synthetic key only.
    const good = { id: sid, delivery: "mock", message: { ...message, channel: "sms", delivery: "mock", witness } };
    let expectedOrder = [sid];
    observations = [good];
    if (failure) {
      const leaf = failure === "empty body" ? { body: "" }
        : failure === "bad E164" ? { to: "2025550123" } : { body: "\u00e9".repeat(8001) };
      const malformed = { ...good, id: malformedSid, message: { ...good.message, ...leaf } };
      const { id: _differentObservationId, message: changed, ...metadata } = malformed;
      assert.deepEqual(metadata, { delivery: "mock" }, "outer metadata remains eligible for matching-record capture");
      assert.deepEqual(changed, { ...good.message, ...leaf }, "only selected content leaf differs, witness/context preserved");
      assert.equal(changed.clientRef, message.clientRef, "malformed record still matches requested clientRef");
      if (failure === "oversized UTF8 body") assert.equal(Buffer.byteLength(String(changed.body), "utf8"), 16002);
      observations = order === "malformed-first" ? [malformed, good] : [good, malformed];
      expectedOrder = order === "malformed-first" ? [malformedSid, sid] : [sid, malformedSid];
    }
    const before = structuredClone(observations);
    assert.deepEqual(observations.map(row => row.id), expectedOrder, "declared input observation order");
    assert.deepEqual(await provider.lookup(message.clientRef), failure ? null : { sid, status: "accepted" },
      "malformed matching peer must fail the complete lookup observation");
    assert.equal(calls.length, 1, "lookup adds exactly one GET");
    assert.deepEqual(await provider.fetchKnown!({ sid, clientRef: message.clientRef, witness }),
      failure ? null : { sid, status: "accepted", providerTime: null },
      "malformed matching peer must fail the complete fetchKnown observation");
    assert.equal(calls.length, 2, "fetchKnown adds exactly one GET");
    assert.deepEqual(calls, Array.from({ length: 2 }, () => ({ endpoint, method: "GET", body: undefined })),
      "one GET per operation, never a POST");
    assert.deepEqual(servedOrders, [expectedOrder, expectedOrder], "both fake responses preserve declared ordering");
    assert.deepEqual(observations, before, "all original observation inputs remain unchanged");
    assert.deepEqual(message, messageBefore, "original preparation input remains unchanged");
  } finally { globalThis.fetch = originalFetch; }
  assert.equal(globalThis.fetch, originalFetch, "original global fetch restored");
}

test("valid matching recovery content remains a positive control", async () => {
  // what_bug_this_catches: disabling recovery to hide malformed-peer handling errors.
  await observe();
});

for (const failure of ["empty body", "bad E164", "oversized UTF8 body"] as const) {
  for (const order of ["malformed-first", "malformed-last"] as const) {
    test(`${failure} / ${order} cannot be masked by a valid peer`, async () => {
      // what_bug_this_catches: skipping malformed matching content and choosing another valid observation's SID.
      await observe(failure, order);
    });
  }
}
