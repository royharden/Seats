/** Finite synthetic GET records only; no listener, real fetch or credential store. */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { createLocalHttpProvider } from "../src/local-http-provider.ts";

const origin = "http://127.0.0.1:20234"; // Fake endpoint literal, never bound.
const endpoint = origin + "/messages";
const key = new Uint8Array(32).fill(7);
const message = { clientRef: "10000000-0000-4000-8000-000000000001", to: "+12025550123", body: "Synthetic recovery record" };
const sid = "20000000-0000-4000-8000-000000000002";
const otherSid = "30000000-0000-4000-8000-000000000003";
const witness = { version: "v1" as const, keyId: "synthetic-recovery", mac: createHmac("sha256", key)
  .update(JSON.stringify(["Seats/local-sink/v1", endpoint, message.clientRef, message.to, message.body])).digest("hex") };
const good = { id: sid, delivery: "mock", message: { ...message, channel: "sms", delivery: "mock", witness } };

async function checkRecovery(records: unknown[], accepted: boolean): Promise<void> {
  const originalFetch = globalThis.fetch;
  const calls: { endpoint: string; method: string | undefined; body: BodyInit | null | undefined }[] = [];
  try {
    globalThis.fetch = (async (input: unknown, init: RequestInit = {}) => {
      calls.push({ endpoint: String(input), method: init.method, body: init.body });
      return new Response(JSON.stringify({ delivery: "mock", messages: records }), {
        status: 200, headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const provider = createLocalHttpProvider({ environment: "test", sinkUrl: origin, timeoutMs: 2000,
      witnessKeyId: witness.keyId, witnessKey: key });
    globalThis.fetch = (() => { throw new Error("uncaptured fetch forbidden in recovery test"); }) as typeof fetch;
    assert.deepEqual(await provider.lookup(message.clientRef), accepted ? { sid, status: "accepted" } : null,
      "lookup must not choose a SID from mixed invalid matching observations");
    assert.equal(calls.length, 1, "lookup issues exactly one GET");
    assert.deepEqual(await provider.fetchKnown!({ sid, clientRef: message.clientRef, witness }),
      accepted ? { sid, status: "accepted", providerTime: null } : null,
      "fetchKnown must not choose a SID from mixed invalid matching observations");
    assert.equal(calls.length, 2, "fetchKnown adds exactly one GET");
    assert.deepEqual(calls, Array.from({ length: 2 }, () => ({ endpoint, method: "GET", body: undefined })),
      "recovery only reads once per operation and never POSTs");
  } finally { globalThis.fetch = originalFetch; }
  assert.equal(globalThis.fetch, originalFetch, "original fetch restored");
}

const variants = [
  { name: "tampered MAC", message: { ...good.message, witness: { ...witness, mac: "0".repeat(64) } } },
  { name: "foreign key ID", message: { ...good.message, witness: { ...witness, keyId: "other-key" } } },
  { name: "unsupported witness version", message: { ...good.message, witness: { ...witness, version: "v2" } } },
  { name: "changed body with old witness", message: { ...good.message, body: "Tampered synthetic body" } },
];

for (const variant of variants) {
  for (const order of ["good-first", "bad-first"] as const) {
    test(`mixed same-clientRef ${variant.name} is uncertain (${order})`, async () => {
      // what_bug_this_catches: skipping an invalid matching witness and selecting a different valid SID.
      const bad = { id: otherSid, delivery: "mock", message: variant.message };
      await checkRecovery(order === "good-first" ? [good, bad] : [bad, good], false);
    });
  }
}

test("a single correctly witnessed recovery record remains accepted", async () => {
  // what_bug_this_catches: making all recovery fail instead of rejecting only ambiguous evidence.
  await checkRecovery([good], true);
});

test("an unrelated clientRef with an invalid witness does not poison valid recovery", async () => {
  // what_bug_this_catches: applying matching-record witness refusal to a different client's observation.
  const unrelated = { id: otherSid, delivery: "mock", message: { ...good.message,
    clientRef: "10000000-0000-4000-8000-000000000009", witness: { ...witness, mac: "0".repeat(64) } } };
  await checkRecovery([unrelated, good], true);
});
