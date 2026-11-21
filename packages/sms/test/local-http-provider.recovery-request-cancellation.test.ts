/** Exactly two deferred fake GET requests, rejected before any response headers. */
import assert from "node:assert/strict";
import test from "node:test";
import { createLocalHttpProvider } from "../src/local-http-provider.ts";

for (const operationName of ["lookup", "fetchKnown"] as const) {
  test(`${operationName} settles null on original GET abort before response headers`, async t => {
    // what_bug_this_catches: missing request-stage cancellation prevents recovery from ever reaching a response.
    const originalFetch = globalThis.fetch;
    const endpoint = "http://127.0.0.1:20234/messages"; // Fake literal, never bound.
    const message = { clientRef: "10000000-0000-4000-8000-000000000001", to: "+12025550123", body: "Synthetic preheader GET" };
    const calls: { endpoint: string; method: string | undefined; body: BodyInit | null | undefined }[] = [];
    let signal: AbortSignal | undefined, abortListener: (() => void) | undefined;
    let rejectRequest: ((reason: unknown) => void) | undefined, rejectedWith: unknown;
    let requestAwaits = 0, bodyAwaits = 0, abortEvents = 0;
    let requestSettled = false, apiSettled = false, watchdogFired = false;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    let operation: Promise<unknown> | undefined;
    try {
      globalThis.fetch = ((input: unknown, init: RequestInit = {}) => {
        calls.push({ endpoint: String(input), method: init.method, body: init.body });
        signal = init.signal ?? undefined;
        const undeliveredResponse = new Response(JSON.stringify({ delivery: "mock", messages: [] }), { status: 200 });
        undeliveredResponse.json = async () => { bodyAwaits++; throw new Error("preheader test must not decode JSON"); };
        requestAwaits++;
        // The response is deliberately never delivered: only the request rejection can settle this fake.
        return new Promise<Response>((_resolve, reject) => {
          rejectRequest = reason => { rejectedWith = reason; requestSettled = true; reject(reason); };
          abortListener = () => { abortEvents++; rejectRequest!(signal!.reason); };
          if (signal?.aborted) abortListener();
          else signal?.addEventListener("abort", abortListener, { once: true });
        });
      }) as typeof fetch;
      const provider = createLocalHttpProvider({ environment: "test", sinkUrl: "http://127.0.0.1:20234",
        timeoutMs: 25, witnessKeyId: "synthetic-get-request", witnessKey: new Uint8Array(32).fill(7) });
      globalThis.fetch = (() => { throw new Error("uncaptured fetch forbidden in preheader test"); }) as typeof fetch;
      operation = (operationName === "lookup" ? provider.lookup(message.clientRef)
        : provider.fetchKnown!({ sid: "20000000-0000-4000-8000-000000000002", clientRef: message.clientRef,
          witness: provider.prepareSubmission!(message)! })).then(value => { apiSettled = true; return value; });
      const missingSettlement = Symbol("missing original GET preheader settlement");
      const result = await Promise.race([operation, new Promise<symbol>(resolve => {
        // Native keepalive for the unref'ed original signal; watchdog firing is a test failure, never proof of abort.
        watchdog = setTimeout(() => { watchdogFired = true; resolve(missingSettlement); }, 750);
      })]);
      assert.notEqual(result, missingSettlement, "missing original GET preheader abort/settlement before 750ms watchdog");
      assert.equal(result, null, "actual recovery API fails closed after request-stage abort");
      assert.ok(signal instanceof AbortSignal);
      assert.equal(signal.aborted, true, "original GET signal actually aborted");
      assert.equal(abortEvents, 1);
      assert.equal(rejectedWith, signal.reason, "request rejection preserves original abort reason identity");
      assert.equal(requestAwaits, 1);
      assert.equal(bodyAwaits, 0, "JSON callback never entered because no response was delivered");
      assert.equal(requestSettled, true);
      assert.equal(apiSettled, true);
      assert.deepEqual(calls, [{ endpoint, method: "GET", body: undefined }], "exactly one GET, never a POST");
    } finally {
      clearTimeout(watchdog);
      if (signal && abortListener) signal.removeEventListener("abort", abortListener);
      if (!requestSettled) rejectRequest?.(new Error("synthetic preheader finally cleanup"));
      try { if (operation) await operation; }
      finally { globalThis.fetch = originalFetch; }
      assert.equal(globalThis.fetch, originalFetch, "fetch restored even on assertion failure");
      assert.equal(requestAwaits === 0 || requestSettled, true, "no deferred request escapes finally");
      assert.equal(operation === undefined || apiSettled, true, "no pending API escapes finally");
      assert.equal(bodyAwaits, 0, "cleanup never delivers headers or enters body decoding");
      t.diagnostic(`requestAwaits=${requestAwaits}; bodyAwaits=${bodyAwaits}; abortEvents=${abortEvents}; watchdogFired=${watchdogFired}; requestSettled=${requestSettled}; apiSettled=${apiSettled}; GETs=${calls.length}; watchdogCleared=true; abortListenerRemoved=true; fetchRestored=true`);
    }
  });
}
