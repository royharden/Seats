import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import http from "node:http";
import { hrtime } from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { createSink } from "../../../infra/local/src/sink.ts";
import { createLocalHttpProvider } from "../src/local-http-provider.ts";

// The provider only talks to a loopback sink on ports 20000-29999. Name a reserved port in
// D87_SINK_TEST_PORT, or the test asks the operating system for one in that range that is free
// now: it binds 127.0.0.1 on a candidate and releases it before the tests reuse it one at a time.
async function freeLoopbackPort(): Promise<number> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const candidate = 20000 + Math.floor(Math.random() * 10000);
    const bound = await new Promise<boolean>(resolve => {
      const probe = http.createServer();
      probe.once("error", () => resolve(false));
      probe.listen(candidate, "127.0.0.1", () => probe.close(() => resolve(true)));
    });
    if (bound) return candidate;
  }
  throw new Error("no free loopback port in 20000-29999");
}
const port = process.env.D87_SINK_TEST_PORT ? Number(process.env.D87_SINK_TEST_PORT) : await freeLoopbackPort();
assert.ok(Number.isInteger(port) && port >= 20000 && port <= 29999, "the sink test port must be in 20000-29999");
const origin = `http://127.0.0.1:${port}`;
const key = new Uint8Array(32).fill(7), clientRef = "10000000-0000-4000-8000-000000000001";
const options = { environment: "test" as const, sinkUrl: origin, timeoutMs: 2000, witnessKeyId: "synthetic-test", witnessKey: key };
const message = { clientRef, to: "+12025550123", body: "Synthetic Seats ride update" };

test("configuration refuses external/production/redirectable sink destinations", () => {
  // what_bug_this_catches: a local proof adapter contacting an actual provider.
  for (const sinkUrl of ["https://127.0.0.1:20234", "http://localhost:20234", "http://192.0.2.1:20234",
    "http://127.0.0.1:80", origin + "/other", origin + "?forward=true", `http://user@127.0.0.1:${port}`])
    assert.throws(() => createLocalHttpProvider({ ...options, sinkUrl }));
  assert.throws(() => createLocalHttpProvider({ ...options, environment: "production" as "test" }));
});

test("real isolated sink records one witnessed synthetic submission and lookup survives adapter restart", async () => {
  // what_bug_this_catches: acceptance without a sink acknowledgement, or lookup
  // that creates a second submission after the original outcome became unknown.
  const sink = createSink("D87 synthetic adapter test");
  // Tests reuse one checked port sequentially. Close each fixture connection so
  // the next server cannot receive an undici stale-connection failure instead
  // of the deliberately observed POST-then-lost-acknowledgement case.
  sink.prependListener("request", (_request, response) => response.setHeader("connection", "close"));
  await new Promise<void>(resolve => sink.listen(port, "127.0.0.1", resolve));
  try {
    assert.equal((sink.address() as AddressInfo).address, "127.0.0.1");
    const provider = createLocalHttpProvider(options), witness = provider.prepareSubmission!(message)!;
    await assert.rejects(provider.submit(message), /witness required/);
    await assert.rejects(provider.submit({ ...message, body: "changed", witness }), /witness required/);
    const before = await (await fetch(origin + "/messages")).json() as { messages: unknown[] };
    assert.equal(before.messages.length, 0);
    const result = await provider.submit({ ...message, witness });
    assert.equal(result.kind, "accepted");
    const restarted = createLocalHttpProvider(options), found = await restarted.lookup(clientRef);
    assert.ok(found);
    if (result.kind === "accepted") {
      assert.equal(found.sid, result.sid);
      assert.deepEqual(await restarted.fetchKnown!({ sid: result.sid, clientRef, witness }),
        { sid: result.sid, status: "accepted", providerTime: null });
      assert.equal(await restarted.fetchKnown!({ sid: "wrong", clientRef, witness }), null);
    }
    const saved = await (await fetch(origin + "/messages")).json() as { delivery: string; messages: { message: Record<string, unknown> }[] };
    assert.equal(saved.delivery, "mock"); assert.equal(saved.messages.length, 1);
    assert.equal(saved.messages[0]!.message.channel, "sms");
    assert.equal(saved.messages[0]!.message.to, message.to);
    assert.equal(saved.messages[0]!.message.body, message.body);
    assert.equal(await createLocalHttpProvider({ ...options, witnessKey: new Uint8Array(32).fill(8) }).lookup(clientRef), null);
  } finally { await new Promise<void>((resolve, reject) => sink.close(error => error ? reject(error) : resolve())); }
});

test("lost POST acknowledgement never retries and a later read observes the saved synthetic message", async () => {
  let posts = 0;
  const saved: unknown[] = [];
  const sid = "10000000-0000-4000-8000-000000000002";
  const sink = http.createServer((req, res) => {
    if (req.method === "GET") { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ delivery: "mock", messages: saved })); return; }
    const parts: Buffer[] = [];
    req.on("data", chunk => parts.push(Buffer.from(chunk)));
    req.on("end", () => { posts++; saved.push({ id: sid, delivery: "mock", message: JSON.parse(Buffer.concat(parts).toString()) }); res.destroy(); });
  });
  await new Promise<void>(resolve => sink.listen(port, "127.0.0.1", resolve));
  try {
    const provider = createLocalHttpProvider(options), witness = provider.prepareSubmission!(message)!;
    assert.deepEqual(await provider.submit({ ...message, witness }), { kind: "lost_response" });
    assert.equal(posts, 1);
    assert.deepEqual(await provider.lookup(clientRef), { sid, status: "accepted" });
    assert.equal(posts, 1);
  } finally { await new Promise<void>((resolve, reject) => sink.close(error => error ? reject(error) : resolve())); }
});

test("an awaited final-barrier delay consumes the original native window and denies late POST", async () => {
  // what_bug_this_catches: awaiting final permission then starting a fresh HTTP
  // timeout. This is the genuine fixed transport seam, not a positive SQL hook.
  let posts = 0;
  const sink = http.createServer((_request, response) => { posts++; response.end(); });
  await new Promise<void>(resolve => sink.listen(port, "127.0.0.1", resolve));
  try {
    const provider = createLocalHttpProvider({ ...options, timeoutMs: 30 });
    const window = provider.openSubmitWindow(), witness = provider.prepareSubmission!(message)!;
    try {
      await delay(60); // Models elapsed await only; issues no SQL permission.
      assert.equal(await window.submit({ ...message, witness }), null);
      assert.equal(await window.submit({ ...message, witness }), null, "exhaustion never renews a window");
      assert.equal(posts, 0);
    } finally { window.close(); }
  } finally { await new Promise<void>((resolve, reject) => sink.close(error => error ? reject(error) : resolve())); }
});

test("scheduler pause past deadline denies POST before the cancellation timer gets event-loop time", async () => {
  // what_bug_this_catches: relying only on an abort callback that has not run
  // after the process was paused; a native elapsed check must refuse dispatch.
  let posts = 0;
  const sink = http.createServer((_request, response) => { posts++; response.end(); });
  await new Promise<void>(resolve => sink.listen(port, "127.0.0.1", resolve));
  try {
    const provider = createLocalHttpProvider({ ...options, timeoutMs: 20 });
    const window = provider.openSubmitWindow(), witness = provider.prepareSubmission!(message)!;
    try {
      const resumeAt = hrtime.bigint() + 40_000_000n;
      while (hrtime.bigint() < resumeAt) { /* Deliberately block the timeout callback. */ }
      assert.equal(await window.submit({ ...message, witness }), null);
      assert.equal(posts, 0);
    } finally { window.close(); }
  } finally { await new Promise<void>((resolve, reject) => sink.close(error => error ? reject(error) : resolve())); }
});

test("active native POST cancellation uses only the window left after await; uncertainty never resends", async () => {
  // what_bug_this_catches: checking expiry before dispatch but giving the active
  // request a new full timeout, or retrying a POST after native cancellation.
  let posts = 0;
  const sockets = new Set<import("node:net").Socket>();
  const sink = http.createServer((request, response) => {
    posts++;
    request.resume();
    // Keep the POST active with response headers but no completed body. The
    // same original signal must cancel response-body I/O as well as fetch.
    response.writeHead(201, { "content-type": "application/json" });
    response.flushHeaders();
    response.write('{"delivery":"mock",');
  });
  sink.on("connection", socket => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); });
  await new Promise<void>(resolve => sink.listen(port, "127.0.0.1", resolve));
  try {
    const provider = createLocalHttpProvider({ ...options, timeoutMs: 600 });
    const window = provider.openSubmitWindow(), witness = provider.prepareSubmission!(message)!;
    try {
      await delay(400);
      const started = hrtime.bigint();
      assert.deepEqual(await window.submit({ ...message, witness }), { kind: "lost_response" });
      const activeMs = Number(hrtime.bigint() - started) / 1_000_000;
      assert.ok(activeMs < 450, `POST cancellation took ${activeMs}ms after 400ms had already elapsed`);
      assert.equal(posts, 1, "a real POST reached the local sink before cancellation");
      assert.equal(await window.submit({ ...message, witness }), null);
      assert.equal(posts, 1, "ambiguous POST is terminal for this window");
    } finally { window.close(); }
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve, reject) => sink.close(error => error ? reject(error) : resolve()));
  }
});

test("a legitimate witnessed submission within the native window stays positive and one-shot", async () => {
  // what_bug_this_catches: repairing expiry by disabling every permitted send,
  // or allowing a successful one-shot window to issue a duplicate POST.
  let posts = 0;
  const sink = createSink("D93 deadline positive local transport seam only");
  sink.prependListener("request", (request, response) => {
    if (request.method === "POST") posts++;
    response.setHeader("connection", "close");
  });
  await new Promise<void>(resolve => sink.listen(port, "127.0.0.1", resolve));
  try {
    const provider = createLocalHttpProvider(options);
    const window = provider.openSubmitWindow(), witness = provider.prepareSubmission!(message)!;
    try {
      await delay(1);
      const result = await window.submit({ ...message, witness });
      assert.equal(result?.kind, "accepted");
      assert.equal(posts, 1);
      assert.equal(await window.submit({ ...message, witness }), null);
      assert.equal(posts, 1);
    } finally { window.close(); }
  } finally { await new Promise<void>((resolve, reject) => sink.close(error => error ? reject(error) : resolve())); }
});
