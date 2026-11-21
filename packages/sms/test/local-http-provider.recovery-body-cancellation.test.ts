/** Exactly two fake GET-body cancellation cases; no socket, HTTP or timer mocks. */
import assert from "node:assert/strict";
import test from "node:test";
import { createLocalHttpProvider } from "../src/local-http-provider.ts";

for (const operationName of ["lookup", "fetchKnown"] as const) {
  test(`${operationName} settles null when the original GET timeout aborts pending JSON`, async t => {
    // what_bug_this_catches: missing GET cancellation leaves recovery body decoding pending indefinitely.
    const originalFetch = globalThis.fetch;
    const endpoint = "http://127.0.0.1:20234/messages"; // Never bound, fake callback only.
    const message = { clientRef: "10000000-0000-4000-8000-000000000001", to: "+12025550123", body: "Synthetic pending GET" };
    const calls: { endpoint: string; method: string | undefined; body: BodyInit | null | undefined }[] = [];
    let signal: AbortSignal | undefined, abortListener: (() => void) | undefined;
    let rejectBody: ((reason: unknown) => void) | undefined, rejectedWith: unknown;
    let bodyAwaits = 0, abortEvents = 0, bodySettled = false, apiSettled = false, watchdogFired = false;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    let operation: Promise<unknown> | undefined;
    try {
      globalThis.fetch = (async (input: unknown, init: RequestInit = {}) => {
        calls.push({ endpoint: String(input), method: init.method, body: init.body });
        signal = init.signal ?? undefined;
        const response = new Response(JSON.stringify({ delivery: "mock", messages: [] }), { status: 200 });
        response.json = () => {
          bodyAwaits++;
          return new Promise((_resolve, reject) => {
            rejectBody = reason => { rejectedWith = reason; bodySettled = true; reject(reason); };
            abortListener = () => { abortEvents++; rejectBody!(signal!.reason); };
            if (signal?.aborted) abortListener();
            else signal?.addEventListener("abort", abortListener, { once: true });
          });
        };
        return response;
      }) as typeof fetch;
      const provider = createLocalHttpProvider({ environment: "test", sinkUrl: "http://127.0.0.1:20234",
        timeoutMs: 25, witnessKeyId: "synthetic-get-body", witnessKey: new Uint8Array(32).fill(7) });
      globalThis.fetch = (() => { throw new Error("uncaptured fetch forbidden in GET-body test"); }) as typeof fetch;
      operation = (operationName === "lookup" ? provider.lookup(message.clientRef)
        : provider.fetchKnown!({ sid: "20000000-0000-4000-8000-000000000002", clientRef: message.clientRef,
          witness: provider.prepareSubmission!(message)! })).then(value => { apiSettled = true; return value; });
      const missingSettlement = Symbol("missing original GET abort/body settlement");
      const result = await Promise.race([operation, new Promise<symbol>(resolve => {
        // Native ref'ed watchdog keeps the original unref'ed AbortSignal timer observable; never proves success.
        watchdog = setTimeout(() => { watchdogFired = true; resolve(missingSettlement); }, 750);
      })]);
      assert.notEqual(result, missingSettlement, "missing original GET abort/body settlement before 750ms watchdog");
      assert.equal(result, null, "aborted JSON decoding makes the actual recovery API fail closed");
      assert.ok(signal instanceof AbortSignal, "GET carries an actual AbortSignal");
      assert.equal(signal.aborted, true, "original GET timeout signal actually aborted");
      assert.equal(bodyAwaits, 1, "successful headers were followed by one pending JSON body await");
      assert.equal(abortEvents, 1, "the actual timeout signal produced one abort event");
      assert.equal(rejectedWith, signal.reason, "body rejected with captured abort reason");
      assert.equal(bodySettled, true);
      assert.equal(apiSettled, true);
      assert.deepEqual(calls, [{ endpoint, method: "GET", body: undefined }], "exactly one GET and no POST");
    } finally {
      clearTimeout(watchdog);
      if (signal && abortListener) signal.removeEventListener("abort", abortListener);
      // A failed mutant leaves the fake body pending. Settle it, and await the API's own catch, before restoring fetch.
      if (!bodySettled) rejectBody?.(new Error("synthetic test finally cleanup"));
      try { if (operation) await operation; }
      finally { globalThis.fetch = originalFetch; }
      assert.equal(globalThis.fetch, originalFetch, "global fetch restored even after an assertion failure");
      assert.equal(bodyAwaits === 0 || bodySettled, true, "every created fake body settled in finally");
      assert.equal(operation === undefined || apiSettled, true, "no pending API promise escapes finally");
      t.diagnostic(`bodyAwaits=${bodyAwaits}; abortEvents=${abortEvents}; watchdogFired=${watchdogFired}; bodySettled=${bodySettled}; apiSettled=${apiSettled}; GETs=${calls.length}; watchdogCleared=true; abortListenerRemoved=true; fetchRestored=true`);
    }
  });
}
