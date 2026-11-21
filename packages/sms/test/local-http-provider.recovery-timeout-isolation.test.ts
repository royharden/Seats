/** Two same-provider recovery sequences; entirely synthetic GET transport. */
import assert from "node:assert/strict";
import test from "node:test";
import { createLocalHttpProvider } from "../src/local-http-provider.ts";

for (const operationName of ["lookup", "fetchKnown"] as const) {
  test(`${operationName} gets fresh timeout custody after an independent read times out`, async t => {
    // what_bug_this_catches: caching an already-expired signal at provider construction poisons later recovery reads.
    const originalFetch = globalThis.fetch;
    const endpoint = "http://127.0.0.1:20234/messages"; // Fake literal, never bound.
    const sid = "20000000-0000-4000-8000-000000000002";
    const message = { clientRef: "10000000-0000-4000-8000-000000000001", to: "+12025550123", body: "Synthetic isolated recovery" };
    const messageBefore = structuredClone(message);
    const calls: { endpoint: string; method: string | undefined; body: BodyInit | null | undefined }[] = [];
    const signals: AbortSignal[] = [], bodyAwaits: [number, number] = [0, 0];
    const timers = new Set<ReturnType<typeof setTimeout>>(), operations: Promise<unknown>[] = [];
    let records: unknown[] = [], firstReject: ((reason: unknown) => void) | undefined;
    let firstListener: (() => void) | undefined, firstReason: unknown;
    let firstSettled = false, firstAborts = 0, settledAPIs = 0, watchdogFirings = 0, staleSignalRefusals = 0;
    let secondAccepted = false;
    async function bounded(pending: Promise<unknown>, stage: string): Promise<unknown> {
      const missing = Symbol(stage);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([pending, new Promise<symbol>(resolve => {
          timer = setTimeout(() => { watchdogFirings++; resolve(missing); }, 750);
          timers.add(timer);
        })]);
        assert.notEqual(result, missing, `${stage}: missing read settlement before 750ms watchdog`);
        return result;
      } finally { clearTimeout(timer); if (timer) timers.delete(timer); }
    }
    try {
      globalThis.fetch = ((input: unknown, init: RequestInit = {}) => {
        const index = calls.length;
        calls.push({ endpoint: String(input), method: init.method, body: init.body });
        const signal = init.signal!;
        signals.push(signal);
        if (signal.aborted) { staleSignalRefusals++; return Promise.reject(signal.reason); }
        if (index === 0) return new Promise<Response>((_resolve, reject) => {
          firstReject = reason => { firstReason = reason; firstSettled = true; reject(reason); };
          firstListener = () => { firstAborts++; firstReject!(signal.reason); };
          signal.addEventListener("abort", firstListener, { once: true });
        });
        const response = new Response(JSON.stringify({ delivery: "mock", messages: records }), { status: 200 });
        const decode = response.json.bind(response);
        response.json = () => { bodyAwaits[1]++; return decode(); };
        return Promise.resolve(response);
      }) as typeof fetch;
      const provider = createLocalHttpProvider({ environment: "test", sinkUrl: "http://127.0.0.1:20234",
        timeoutMs: 25, witnessKeyId: "synthetic-read-isolation", witnessKey: new Uint8Array(32).fill(7) });
      globalThis.fetch = (() => { throw new Error("uncaptured fetch forbidden in isolation test"); }) as typeof fetch;
      const witness = provider.prepareSubmission!(message)!;
      records = [{ id: sid, delivery: "mock", message: { ...message, channel: "sms", delivery: "mock", witness } }];
      const recordsBefore = structuredClone(records);
      const read = () => {
        const pending = (operationName === "lookup" ? provider.lookup(message.clientRef)
          : provider.fetchKnown!({ sid, clientRef: message.clientRef, witness }))
          .then(value => { settledAPIs++; return value; });
        operations.push(pending);
        return pending;
      };
      assert.equal(await bounded(read(), "first original GET abort"), null);
      assert.equal(signals[0]!.aborted, true, "first original signal actually aborted");
      assert.equal(firstAborts, 1);
      assert.equal(firstReason, signals[0]!.reason, "first request rejects with original abort reason identity");
      const second = await bounded(read(), "second independent GET");
      secondAccepted = second !== null && typeof second === "object" && (second as { status?: string }).status === "accepted";
      assert.deepEqual(second, operationName === "lookup" ? { sid, status: "accepted" }
        : { sid, status: "accepted", providerTime: null }, "second independent read must succeed after first timeout");
      assert.notEqual(signals[0], signals[1], "each read has a distinct original timeout signal");
      assert.equal(signals[1]!.aborted, false, "second successful request uses not-yet-aborted signal");
      assert.equal(staleSignalRefusals, 0);
      assert.deepEqual(bodyAwaits, [0, 1], "first request has no body, second successful response decodes once");
      assert.deepEqual(calls, Array.from({ length: 2 }, () => ({ endpoint, method: "GET", body: undefined })), "two GETs, no POST");
      assert.deepEqual(records, recordsBefore, "original recovery fixture unchanged");
      assert.deepEqual(message, messageBefore, "original preparation input unchanged");
    } finally {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      if (signals[0] && firstListener) signals[0].removeEventListener("abort", firstListener);
      if (!firstSettled) firstReject?.(new Error("synthetic isolation finally cleanup"));
      try { await Promise.all(operations); }
      finally { globalThis.fetch = originalFetch; }
      assert.equal(globalThis.fetch, originalFetch);
      assert.equal(firstReject === undefined || firstSettled, true, "deferred first request settled before exit");
      assert.equal(settledAPIs, operations.length, "all actual API calls settled before exit");
      assert.equal(timers.size, 0);
      t.diagnostic(`GETs=${calls.length}; firstAborts=${firstAborts}; distinctSignals=${signals.length === 2 && signals[0] !== signals[1]}; bodyAwaits=${bodyAwaits.join(",")}; secondAccepted=${secondAccepted}; staleSignalRefusals=${staleSignalRefusals}; watchdogFirings=${watchdogFirings}; firstSettled=${firstSettled}; settledAPIs=${settledAPIs}; watchdogsCleared=true; listenerRemoved=true; fetchRestored=true`);
    }
  });
}
