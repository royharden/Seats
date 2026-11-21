/** Local HTTP provider request/response logic under an injected in-memory fake
 * fetch. No listener, socket, port, network or provider is used. The provider
 * captures globalThis.fetch at creation; each test installs the fake only for
 * creation, then installs a trap and restores the original fetch afterwards.
 * Real listener checks require their own reservation and execution grant. */
import assert from "node:assert/strict";
import test from "node:test";
import { createHmac } from "node:crypto";
import { hrtime } from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { createLocalHttpProvider, type LocalHttpProvider, type LocalHttpProviderOptions } from "../src/local-http-provider.ts";

const origin = "http://127.0.0.1:20234"; // Never bound: the fake transport owns every request.
const endpoint = origin + "/messages";
const keyBytes = new Uint8Array(32).fill(7);
const clientRef = "10000000-0000-4000-8000-000000000001";
const sid = "20000000-0000-4000-8000-000000000002";
const options: LocalHttpProviderOptions = { environment: "test", sinkUrl: origin, timeoutMs: 2000, witnessKeyId: "synthetic-test", witnessKey: keyBytes };
const message = { clientRef, to: "+12025550123", body: "Synthetic Seats ride update" };

interface Recorded {
  endpoint: string; method: string | undefined; redirect: string | undefined; cache: string | undefined;
  headers: Record<string, string>; body: string | undefined; signal: AbortSignal | undefined;
}
type Handler = (call: Recorded) => Response | Promise<Response>;

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}
function expectedMac(key: Uint8Array, m: { clientRef: string; to: string; body: string }): string {
  return createHmac("sha256", Buffer.from(key))
    .update(JSON.stringify(["Seats/local-sink/v1", endpoint, m.clientRef, m.to, m.body])).digest("hex");
}

/** Creates the provider with a recording fake fetch, then traps global fetch so
 * any non-captured network use fails, and restores the original afterwards. */
async function withFake<T>(handler: Handler, run: (p: LocalHttpProvider, calls: Recorded[]) => Promise<T>,
  opts: LocalHttpProviderOptions = options): Promise<T> {
  const original = globalThis.fetch, calls: Recorded[] = [];
  const fake = (async (input: unknown, init: RequestInit = {}) => {
    const headers: Record<string, string> = {};
    new Headers(init.headers ?? {}).forEach((v, k) => { headers[k] = v; });
    const call: Recorded = { endpoint: String(input), method: init.method, redirect: init.redirect, cache: init.cache,
      headers, body: typeof init.body === "string" ? init.body : init.body == null ? undefined : "<non-string>",
      signal: init.signal ?? undefined };
    calls.push(call);
    return await handler(call);
  }) as typeof fetch;
  // One outer finally restores the original fetch on every path, including a
  // creation refusal, so a throw can never leave the fake or the trap installed.
  try {
    globalThis.fetch = fake;
    const provider = createLocalHttpProvider(opts);
    globalThis.fetch = (() => { throw new Error("global fetch trapped: no real network"); }) as typeof fetch;
    return await run(provider, calls);
  } finally { globalThis.fetch = original; }
}

test("withFake restores the original global fetch after a creation refusal", async () => {
  // what_bug_this_catches: a refused configuration leaving the fake or trap installed for later tests.
  const before = globalThis.fetch;
  let ran = false;
  await assert.rejects(withFake(() => json({}), async () => { ran = true; }, { ...options, sinkUrl: "http://localhost:20234" }),
    { message: "Local synthetic provider configuration unavailable" });
  assert.equal(ran, false);
  assert.equal(globalThis.fetch, before, "original fetch restored after creation throw");
});

const saved = (entries: unknown[]) => json({ delivery: "mock", messages: entries });
const entry = (id: string, m: Record<string, unknown>) => ({ id, delivery: "mock", message: { ...m, channel: "sms", delivery: "mock" } });
const witnessOf = (key = keyBytes) => ({ version: "v1" as const, keyId: "synthetic-test", mac: expectedMac(key, message) });

test("config refuses external, production, redirect, credential, path and query sink URLs without any request", async () => {
  // what_bug_this_catches: a local proof adapter accepting a destination that could reach a real provider.
  let invoked = 0;
  const original = globalThis.fetch;
  globalThis.fetch = (async () => { invoked++; return json({}); }) as typeof fetch;
  try {
    for (const sinkUrl of ["https://127.0.0.1:20234", "http://localhost:20234", "http://192.0.2.1:20234",
      "http://127.0.0.1:80", "http://127.0.0.1:19999", "http://127.0.0.1:30000", "http://127.0.0.1",
      origin + "/other", origin + "/messages", origin + "/?forward=https://api.example", origin + "/#frag",
      "http://user@127.0.0.1:20234", "http://user:pass@127.0.0.1:20234", "http://[::1]:20234"])
      assert.throws(() => createLocalHttpProvider({ ...options, sinkUrl }),
        { message: "Local synthetic provider configuration unavailable" }, sinkUrl);
    for (const bad of [{ environment: "production" as "test" }, { timeoutMs: 0 }, { timeoutMs: 30001 }, { timeoutMs: 1.5 },
      { witnessKeyId: "" }, { witnessKeyId: "bad id" }, { witnessKey: new Uint8Array(31) }, { witnessKey: new Uint8Array(33) }])
      assert.throws(() => createLocalHttpProvider({ ...options, ...bad }),
        { message: "Local synthetic provider configuration unavailable" }, JSON.stringify(bad));
    assert.equal(invoked, 0, "configuration never contacts the transport");
  } finally { globalThis.fetch = original; }
});

test("transport is captured at creation; a later global fetch replacement is never used", async () => {
  // what_bug_this_catches: the adapter resolving fetch lazily so a swapped global could redirect traffic.
  await withFake(() => json({ delivery: "mock", id: sid }, 201), async (p, calls) => {
    const result = await p.submit({ ...message, witness: p.prepareSubmission!(message)! });
    assert.deepEqual(result, { kind: "accepted", sid });
    assert.equal(calls.length, 1);
  });
});

test("submit sends exactly one witnessed POST with the exact endpoint, method, redirect, headers and body", async () => {
  // what_bug_this_catches: redirectable/extra-field requests or a witness not bound to the endpoint and content.
  await withFake(() => json({ delivery: "mock", id: sid }, 201), async (p, calls) => {
    const witness = p.prepareSubmission!(message)!;
    assert.deepEqual(witness, witnessOf());
    const result = await p.submit({ ...message, witness, extra: "must-not-leak" } as typeof message & { witness: typeof witness });
    assert.deepEqual(result, { kind: "accepted", sid });
    assert.equal(calls.length, 1);
    const call = calls[0]!;
    assert.equal(call.endpoint, endpoint);
    assert.equal(call.method, "POST");
    assert.equal(call.redirect, "error");
    assert.deepEqual(call.headers, { "content-type": "application/json" });
    assert.ok(call.signal instanceof AbortSignal);
    assert.deepEqual(JSON.parse(call.body!), { ...message, channel: "sms", delivery: "mock", witness: witnessOf() });
    assert.ok(!call.body!.includes("must-not-leak"), "only captured fields are sent");
  });
});

test("submit refuses missing, stale or foreign-key witnesses and invalid content before any request", async () => {
  // what_bug_this_catches: posting content that was not committed with a matching stored witness.
  await withFake(() => json({ delivery: "mock", id: sid }, 201), async (p, calls) => {
    const witness = p.prepareSubmission!(message)!;
    await assert.rejects(p.submit(message), /witness required/);
    await assert.rejects(p.submit({ ...message, body: "changed", witness }), /witness required/);
    await assert.rejects(p.submit({ ...message, to: "+12025550199", witness }), /witness required/);
    await assert.rejects(p.submit({ ...message, witness: witnessOf(new Uint8Array(32).fill(8)) }), /witness required/);
    await assert.rejects(p.submit({ ...message, witness: { ...witness, keyId: "other" } }), /witness required/);
    await assert.rejects(p.submit({ ...message, witness: { ...witness, mac: "zz" } }), /witness required/);
    for (const bad of [{ clientRef: "not-a-uuid" }, { to: "2025550123" }, { body: "" }, { body: "x".repeat(16001) }])
      assert.throws(() => p.prepareSubmission!({ ...message, ...bad }), /request unavailable/);
    await assert.rejects(p.submit({ ...message, clientRef: "nope", witness }), /request unavailable/);
    assert.equal(calls.length, 0, "no refused submission reaches the transport");
  });
});

test("non-201, malformed, non-mock or bad-id acknowledgements and transport errors are lost_response, never retried", async () => {
  // what_bug_this_catches: treating an ambiguous acknowledgement as accepted, or resending after uncertainty.
  const cases: [string, Handler][] = [
    ["200", () => json({ delivery: "mock", id: sid }, 200)],
    ["500", () => json({ delivery: "mock", id: sid }, 500)],
    ["302", () => new Response(null, { status: 302, headers: { location: "https://api.example/" } })],
    ["malformed json", () => new Response("{\"delivery\":\"mock\",", { status: 201 })],
    ["null json", () => json(null, 201)],
    ["array json", () => json([sid], 201)],
    ["live delivery", () => json({ delivery: "live", id: sid }, 201)],
    ["bad id", () => json({ delivery: "mock", id: "not-a-uuid" }, 201)],
    ["numeric id", () => json({ delivery: "mock", id: 7 }, 201)],
    ["transport throws", () => { throw new TypeError("fetch failed"); }],
  ];
  for (const [name, handler] of cases) {
    await withFake(handler, async (p, calls) => {
      const witness = p.prepareSubmission!(message)!;
      assert.deepEqual(await p.submit({ ...message, witness }), { kind: "lost_response" }, name);
      assert.equal(calls.length, 1, `${name}: exactly one POST, no retry`);
    });
  }
});

test("a submit window is one-shot after success, loss, close or refusal", async () => {
  // what_bug_this_catches: reusing custody to issue a duplicate POST.
  await withFake(() => json({ delivery: "mock", id: sid }, 201), async (p, calls) => {
    const witness = p.prepareSubmission!(message)!;
    const ok = p.openSubmitWindow();
    assert.deepEqual(await ok.submit({ ...message, witness }), { kind: "accepted", sid });
    assert.equal(await ok.submit({ ...message, witness }), null);
    const closed = p.openSubmitWindow(); closed.close();
    assert.equal(await closed.submit({ ...message, witness }), null);
    const refused = p.openSubmitWindow();
    await assert.rejects(refused.submit(message), /witness required/);
    assert.equal(await refused.submit({ ...message, witness }), null, "a refused window is still consumed");
    assert.equal(calls.length, 1);
  });
  await withFake(() => { throw new TypeError("reset"); }, async (p, calls) => {
    const window = p.openSubmitWindow(), witness = p.prepareSubmission!(message)!;
    assert.deepEqual(await window.submit({ ...message, witness }), { kind: "lost_response" });
    assert.equal(await window.submit({ ...message, witness }), null);
    assert.equal(calls.length, 1);
  });
});

test("an elapsed or scheduler-paused window denies the POST before transport", async () => {
  // what_bug_this_catches: a deadline that a later submit renews, or that relies only on a timer callback.
  await withFake(() => json({ delivery: "mock", id: sid }, 201), async (p, calls) => {
    const window = p.openSubmitWindow(), witness = p.prepareSubmission!(message)!;
    // Load can only lengthen the wait, so 150ms past a 50ms window cannot flake.
    try { await delay(150); assert.equal(await window.submit({ ...message, witness }), null); }
    finally { window.close(); }
    assert.equal(calls.length, 0);
  }, { ...options, timeoutMs: 50 });
  await withFake(() => json({ delivery: "mock", id: sid }, 201), async (p, calls) => {
    const window = p.openSubmitWindow(), witness = p.prepareSubmission!(message)!;
    try {
      const resumeAt = hrtime.bigint() + 100_000_000n; // 100ms block past a 30ms window
      while (hrtime.bigint() < resumeAt) { /* block the abort timer */ }
      assert.equal(await window.submit({ ...message, witness }), null);
    } finally { window.close(); }
    assert.equal(calls.length, 0);
  }, { ...options, timeoutMs: 30 });
});

test("an active POST is cancelled by the original window signal and the remaining window only", async () => {
  // what_bug_this_catches: giving the request a fresh full timeout after an awaited barrier.
  const hang: Handler = call => new Promise<Response>((_resolve, reject) => {
    call.signal!.addEventListener("abort", () => reject(call.signal!.reason), { once: true });
  });
  await withFake(hang, async (p, calls) => {
    const window = p.openSubmitWindow(), witness = p.prepareSubmission!(message)!;
    try {
      // 1000ms window, 500ms already spent: about 500ms remain. A fresh full timeout
      // would hold the POST at least 1000ms, so a < 850ms bound keeps that property
      // and leaves about 350ms of slack for host load. The 500ms margin before
      // expiry keeps a late delay() from turning this into a pre-dispatch refusal.
      await delay(500);
      const started = hrtime.bigint();
      assert.deepEqual(await window.submit({ ...message, witness }), { kind: "lost_response" });
      const activeMs = Number(hrtime.bigint() - started) / 1_000_000;
      assert.ok(activeMs < 850, `cancellation took ${activeMs}ms after 500ms of a 1000ms window`);
      assert.equal(calls.length, 1);
      assert.equal(calls[0]!.signal!.aborted, true);
      assert.equal(await window.submit({ ...message, witness }), null);
      assert.equal(calls.length, 1);
    } finally { window.close(); }
  }, { ...options, timeoutMs: 1000 });
});

test("an acknowledgement that arrives after the deadline, ignoring cancellation, is lost_response", async () => {
  // what_bug_this_catches: a late positive acknowledgement becoming accepted evidence after custody elapsed.
  await withFake(async () => {
    const resumeAt = hrtime.bigint() + 150_000_000n; // 150ms stall past a 50ms window
    while (hrtime.bigint() < resumeAt) { /* transport ignores the signal and stalls the loop */ }
    return json({ delivery: "mock", id: sid }, 201);
  }, async (p, calls) => {
    const witness = p.prepareSubmission!(message)!;
    assert.deepEqual(await p.submit({ ...message, witness }), { kind: "lost_response" });
    assert.equal(calls.length, 1);
  }, { ...options, timeoutMs: 50 });
});

test("lookup and fetchKnown issue a non-redirecting, uncached GET and return the exact success shapes", async () => {
  // what_bug_this_catches: recovery reads that follow redirects, cache, or create submissions.
  const stored = entry(sid, { ...message, witness: witnessOf() });
  await withFake(() => saved([stored]), async (p, calls) => {
    const witness = p.prepareSubmission!(message)!;
    assert.deepEqual(await p.lookup(clientRef), { sid, status: "accepted" });
    assert.deepEqual(await p.fetchKnown!({ sid, clientRef, witness }), { sid, status: "accepted", providerTime: null });
    assert.equal(await p.fetchKnown!({ sid: "30000000-0000-4000-8000-000000000003", clientRef, witness }), null);
    assert.equal(await p.fetchKnown!({ sid, clientRef, witness: witnessOf(new Uint8Array(32).fill(9)) }), null);
    assert.equal(calls.length, 4);
    for (const call of calls) {
      assert.equal(call.endpoint, endpoint);
      assert.equal(call.method, "GET");
      assert.equal(call.redirect, "error");
      assert.equal(call.cache, "no-store");
      assert.equal(call.body, undefined);
      assert.ok(call.signal instanceof AbortSignal);
    }
  });
});

test("lookup refuses invalid refs locally and fails closed on bad, tampered, duplicate or foreign-key stores", async () => {
  // what_bug_this_catches: choosing a SID from ambiguous or unwitnessed observations.
  await withFake(() => saved([]), async (p, calls) => {
    assert.equal(await p.lookup("not-a-uuid"), null);
    assert.equal(calls.length, 0, "an invalid clientRef never reaches the transport");
  });
  const other = { ...message, clientRef: "10000000-0000-4000-8000-000000000009" };
  const good = entry(sid, { ...message, witness: witnessOf() });
  const cases: [string, Handler, unknown][] = [
    ["empty", () => saved([]), null],
    ["500", () => json({ delivery: "mock", messages: [good] }, 500), null],
    ["non-mock store", () => json({ delivery: "live", messages: [good] }), null],
    ["messages not array", () => json({ delivery: "mock", messages: good }), null],
    ["malformed json", () => new Response("{", { status: 200 }), null],
    ["transport throws", () => { throw new TypeError("fetch failed"); }, null],
    ["duplicate observations", () => saved([good, entry("30000000-0000-4000-8000-000000000003", { ...message, witness: witnessOf() })]), null],
    ["tampered body", () => saved([entry(sid, { ...message, body: "changed", witness: witnessOf() })]), null],
    ["foreign key witness", () => saved([entry(sid, { ...message, witness: witnessOf(new Uint8Array(32).fill(8)) })]), null],
    ["bad entry id", () => saved([{ ...good, id: "nope" }]), null],
    ["non-sms channel", () => saved([{ ...good, message: { ...good.message, channel: "voice" } }]), null],
    ["live entry", () => saved([{ ...good, delivery: "live" }]), null],
    ["only other clientRef", () => saved([entry(sid, { ...other, witness: { version: "v1", keyId: "synthetic-test", mac: expectedMac(keyBytes, other) } })]), null],
    ["good among unrelated", () => saved([entry("30000000-0000-4000-8000-000000000003", { ...other, witness: {} }), good]), { sid, status: "accepted" }],
  ];
  for (const [name, handler, expected] of cases) {
    await withFake(handler, async (p, calls) => {
      assert.deepEqual(await p.lookup(clientRef), expected, name);
      assert.equal(calls.length, 1, `${name}: one read, no submission`);
      assert.equal(calls[0]!.method, "GET", name);
    });
  }
});

test("witness key material never appears in any request and refusals do not echo content", async () => {
  // what_bug_this_catches: leaking the witness secret or recipient/body through the transport or errors.
  const secretKey = new Uint8Array(32).map((_, i) => 200 - i);
  const forms = [Buffer.from(secretKey).toString("hex"), Buffer.from(secretKey).toString("base64"), JSON.stringify(Array.from(secretKey))];
  await withFake(() => json({ delivery: "mock", id: sid }, 201), async (p, calls) => {
    const witness = p.prepareSubmission!(message)!;
    assert.deepEqual(Object.keys(witness).sort(), ["keyId", "mac", "version"]);
    await p.submit({ ...message, witness });
    await p.lookup(clientRef);
    for (const call of calls) {
      const text = JSON.stringify(call.headers) + (call.body ?? "") + call.endpoint;
      for (const form of forms) assert.ok(!text.includes(form), "key material absent from request");
    }
    const error = await p.submit({ ...message, body: "private body text", witness }).catch(e => e as Error);
    assert.ok(error instanceof Error);
    assert.ok(!error.message.includes("private body text") && !error.message.includes(message.to));
    try { createLocalHttpProvider({ ...options, sinkUrl: "http://user:hunter2@127.0.0.1:20234" }); assert.fail("must refuse"); }
    catch (e) { assert.ok(!(e as Error).message.includes("hunter2")); }
  }, { ...options, witnessKey: secretKey });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

/** Keep a native watchdog alive even though the provider's deadline timer is unref'd. */
async function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("fake transport did not settle within 5s")), 5000);
    })]);
  } finally { clearTimeout(timer); }
}

test("final cleanup aborts the captured signal after success, bad status or POST json rejection", async () => {
  // what_bug_this_catches: a terminal POST outcome leaving native cancellation custody alive.
  const rejectedBody = () => {
    const response = json({}, 201);
    response.json = async () => { throw new Error("synthetic response body read rejected"); };
    return response;
  };
  const cases: [Handler, unknown][] = [
    [() => json({ delivery: "mock", id: sid }, 201), { kind: "accepted", sid }],
    [() => json({}, 500), { kind: "lost_response" }],
    [rejectedBody, { kind: "lost_response" }],
  ];
  for (const [handler, expected] of cases) {
    let aborts = 0;
    await withFake(call => {
      call.signal!.addEventListener("abort", () => { aborts++; }, { once: true });
      return handler(call);
    }, async (p, calls) => {
      const window = p.openSubmitWindow(), witness = p.prepareSubmission!(message)!;
      try {
        assert.deepEqual(await bounded(window.submit({ ...message, witness })), expected);
        assert.equal(calls.length, 1);
        assert.equal(calls[0]!.signal!.aborted, true, "final cleanup must abort captured signal");
        assert.equal(aborts, 1, "one cleanup abort event");
        assert.equal(await bounded(window.submit({ ...message, witness })), null);
        assert.equal(calls.length, 1, "terminal outcome never retries");
      } finally { window.close(); }
      assert.equal(aborts, 1, "repeated close is idempotent");
    });
  }
});

test("explicit close cancels a pending POST once and consumes its submit window", async () => {
  // what_bug_this_catches: close failing to signal an already dispatched request, or permitting retry.
  const entered = deferred<Recorded>(), response = deferred<Response>();
  await withFake(call => {
    call.signal!.addEventListener("abort", () => response.reject(call.signal!.reason), { once: true });
    entered.resolve(call);
    return response.promise;
  }, async (p, calls) => {
    const window = p.openSubmitWindow(), witness = p.prepareSubmission!(message)!;
    const result = bounded(window.submit({ ...message, witness }));
    try {
      const call = await bounded(entered.promise);
      assert.equal(call.signal!.aborted, false);
      window.close();
      assert.equal(call.signal!.aborted, true);
      assert.deepEqual(await result, { kind: "lost_response" });
      assert.equal(await bounded(window.submit({ ...message, witness })), null);
      assert.equal(calls.length, 1, "one dispatched POST, no replacement request");
    } finally { window.close(); response.resolve(json({}, 500)); await result; }
  });
});

test("explicit close cancels pending POST body decoding through the same request signal", async () => {
  // what_bug_this_catches: response headers ending cancellation custody before body decoding finishes.
  const decoding = deferred<Recorded>(), body = deferred<unknown>();
  await withFake(call => {
    const response = json({}, 201);
    response.json = () => {
      call.signal!.addEventListener("abort", () => body.reject(call.signal!.reason), { once: true });
      decoding.resolve(call);
      return body.promise;
    };
    return response;
  }, async (p, calls) => {
    const window = p.openSubmitWindow(), witness = p.prepareSubmission!(message)!;
    const result = bounded(window.submit({ ...message, witness }));
    try {
      const call = await bounded(decoding.promise);
      assert.equal(call.signal!.aborted, false);
      window.close();
      assert.equal(call.signal!.aborted, true);
      assert.deepEqual(await result, { kind: "lost_response" });
      assert.equal(await bounded(window.submit({ ...message, witness })), null);
      assert.equal(calls.length, 1, "body cancellation never resends POST");
    } finally { window.close(); body.resolve({ delivery: "mock", id: sid }); await result; }
  });
});

test("POST body decoding beyond the original deadline is refused before its abort timer runs", async () => {
  // what_bug_this_catches: accepting a decoded positive body without a fresh monotonic deadline check.
  const decoding = deferred<Recorded>(), body = deferred<unknown>();
  await withFake(call => {
    const response = json({}, 201);
    response.json = () => { decoding.resolve(call); return body.promise; }; // Deliberately ignores abort.
    return response;
  }, async (p, calls) => {
    const window = p.openSubmitWindow(), witness = p.prepareSubmission!(message)!;
    const result = bounded(window.submit({ ...message, witness }));
    try {
      const call = await bounded(decoding.promise);
      const resumeAt = hrtime.bigint() + 150_000_000n;
      while (hrtime.bigint() < resumeAt) { /* Hold the event loop past the 50ms window. */ }
      assert.equal(call.signal!.aborted, false, "abort timer has not had event-loop time");
      body.resolve({ delivery: "mock", id: sid });
      assert.deepEqual(await result, { kind: "lost_response" });
      assert.equal(call.signal!.aborted, true, "finally still cleans up late body outcome");
      assert.equal(await bounded(window.submit({ ...message, witness })), null);
      assert.equal(calls.length, 1, "late body never creates a second POST");
    } finally { body.resolve({ delivery: "mock", id: sid }); window.close(); await result; }
  }, { ...options, timeoutMs: 50 });
});
