/** All HTTP responses are injected. No credential, provider or phone effect. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createTwilioVerifyHTTP, type TwilioVerifyHTTPOptions, type TwilioVerifyHTTPReply } from "./twilio-verify-http.ts";
const account = "AC" + "a".repeat(32), service = "VA" + "b".repeat(32), verification = "VE" + "c".repeat(32), apiKey = "SK" + "d".repeat(32);
const phone = "+12025550123", base = "https://verify.twilio.com/v2/Services/" + service;
const data = (patch: Record<string, unknown> = {}) => ({ account_sid: account, service_sid: service, sid: verification, to: phone, channel: "sms", status: "pending", ...patch });
function response(url: string, body: unknown, status = 201): TwilioVerifyHTTPReply {
  return { url, status, redirected: false, body: new Response(JSON.stringify(body)).body };
}
function fixture(patch: Partial<TwilioVerifyHTTPOptions> = {}) {
  const calls: { url: string; init: Readonly<RequestInit> }[] = [];
  const options: TwilioVerifyHTTPOptions = { accountSid: account, serviceSid: service,
    credential: { kind: "api-key", apiKeySid: apiKey, secret: "e".repeat(32) }, codeLength: 6, requestTimeoutMs: 100,
    transport: async (url, init) => { calls.push({ url, init }); return response(url, data({ status: url.endsWith("/VerificationCheck") ? "approved" : "pending" })); }, ...patch };
  return { options, calls, http: createTwilioVerifyHTTP(options) };
}
test("exact configured TLS service/start form, credentials and verified response identities", async () => {
  const f = fixture(); assert.deepEqual(await f.http.start(phone), { kind: "sent", verificationSid: verification });
  const call = f.calls[0]!; assert.equal(call.url, base + "/Verifications");
  assert.deepEqual(Object.fromEntries(new URLSearchParams(String(call.init.body))), { To: phone, Channel: "sms" });
  assert.equal(call.init.method, "POST"); assert.equal(call.init.redirect, "error"); assert.equal(call.init.credentials, "omit");
  assert.equal(call.init.cache, "no-store"); assert.equal(call.init.referrerPolicy, "no-referrer"); assert.ok(call.init.signal?.aborted);
  assert.equal((call.init.headers as Record<string, string>).authorization, "Basic " + Buffer.from(apiKey + ":" + "e".repeat(32)).toString("base64"));
});
test("verification checks use exact SID and code, and never a phone-only lookup", async () => {
  const f = fixture(); assert.deepEqual(await f.http.check(phone, verification, "123456"), { kind: "approved" });
  assert.equal(f.calls[0]!.url, base + "/VerificationCheck");
  assert.deepEqual(Object.fromEntries(new URLSearchParams(String(f.calls[0]!.init.body))), { VerificationSid: verification, Code: "123456" });
});
for (const status of [200, 201]) test("documented check HTTP" + status + " requires authentic approved status", async () => {
  const f = fixture({ transport: async url => response(url, data({ status: "approved", valid: false }), status) });
  assert.deepEqual(await f.http.check(phone, verification, "123456"), { kind: "approved" });
});
test("legacy valid=true without approved status cannot create a proof", async () => {
  const f = fixture({ transport: async url => response(url, data({ status: "pending", valid: true })) });
  assert.deepEqual(await f.http.check(phone, verification, "123456"), { kind: "invalid" });
});
test("account/service/SID/phone/channel drift and unknown fields never verify", async () => {
  for (const patch of [{ account_sid: "AC" + "f".repeat(32) }, { service_sid: "VA" + "f".repeat(32) },
    { sid: "VE" + "f".repeat(32) }, { sid: "bad" }, { to: "+12025550124" }, { channel: "call" }, { status: "unknown" }]) {
    const f = fixture({ transport: async url => response(url, data({ status: "approved", ...patch })) });
    assert.deepEqual(await f.http.check(phone, verification, "123456"), { kind: "uncertain" });
  }
});
test("malformed/missing provider JSON never verifies or becomes a usable send", async () => {
  for (const value of [null, [], "approved", {}, { valid: true }]) {
    const f = fixture({ transport: async url => response(url, value) });
    assert.deepEqual(await f.http.start(phone), { kind: "uncertain" });
    assert.deepEqual(await f.http.check(phone, verification, "123456"), { kind: "uncertain" });
  }
});
test("redirects, wrong final URLs and server errors are uncertain without retry", async () => {
  for (const change of ["redirect", "url", "server", "missing-body"]) {
    let calls = 0; const f = fixture({ transport: async url => { calls++; return {
      ...response(url, data({ status: "approved" })), redirected: change === "redirect",
      url: change === "url" ? "https://other.invalid/" : url, status: change === "server" ? 503 : 201,
      ...(change === "missing-body" ? { body: null } : {}) }; } });
    assert.deepEqual(await f.http.check(phone, verification, "123456"), { kind: "uncertain" }); assert.equal(calls, 1);
  }
});
test("404 after expired/approved/deleted remote SID cannot be inferred as success", async () => {
  const f = fixture({ transport: async url => response(url, { status: "approved" }, 404) });
  assert.deepEqual(await f.http.check(phone, verification, "123456"), { kind: "uncertain" });
});
test("known terminal or pending remote status remains invalid", async () => {
  for (const status of ["pending", "expired", "canceled", "failed", "deleted", "max_attempts_reached"]) {
    const f = fixture({ transport: async url => response(url, data({ status })) });
    assert.deepEqual(await f.http.check(phone, verification, "123456"), { kind: "invalid" });
  }
});
test("wrong code/phone/SID shape fails before any transport", async () => {
  const f = fixture(); for (const code of ["12345", "1234567", " 123456", "12345x", ""]) {
    assert.deepEqual(await f.http.check(phone, verification, code), { kind: "invalid" });
  }
  assert.deepEqual(await f.http.check(phone, "bad", "123456"), { kind: "invalid" });
  assert.deepEqual(await f.http.start("2025550123"), { kind: "failed" }); assert.equal(f.calls.length, 0);
});
test("explicit service code length is required; no implicit six-digit default", async () => {
  const f = fixture({ codeLength: 4 }); assert.deepEqual(await f.http.check(phone, verification, "1234"), { kind: "approved" });
  assert.deepEqual(await f.http.check(phone, verification, "123456"), { kind: "invalid" }); assert.equal(f.calls.length, 1);
});
test("bad or absent server configuration refuses construction", () => {
  const good = fixture().options;
  for (const patch of [{ accountSid: "" }, { serviceSid: "https://other.invalid" }, { credential: null },
    { credential: { kind: "api-key", apiKeySid: apiKey, secret: "secret\n" } }, { codeLength: 0 }, { codeLength: undefined },
    { requestTimeoutMs: 0 }, { requestTimeoutMs: 30_001 }, { transport: undefined }]) {
    assert.throws(() => createTwilioVerifyHTTP({ ...good, ...patch } as TwilioVerifyHTTPOptions), /configuration unavailable/);
  }
});
test("account-token route is explicit and cannot replace account identity", async () => {
  const f = fixture({ credential: { kind: "account-token", authToken: "f".repeat(32) } }); await f.http.start(phone);
  assert.equal((f.calls[0]!.init.headers as Record<string, string>).authorization, "Basic " + Buffer.from(account + ":" + "f".repeat(32)).toString("base64"));
});
test("configuration mutation cannot retarget captured service, credentials or transport", async () => {
  const f = fixture(); Object.assign(f.options, { accountSid: "bad", serviceSid: "bad", transport: () => { throw Error(); } });
  Object.assign(f.options.credential, { secret: "changed" });
  assert.deepEqual(await f.http.start(phone), { kind: "sent", verificationSid: verification }); assert.equal(f.calls[0]!.url, base + "/Verifications");
});
test("network exceptions expose no raw phone, key, code or provider error", async () => {
  let calls = 0; const f = fixture({ transport: async () => { calls++; throw Error("private-phone-key-code"); } });
  assert.deepEqual(await f.http.start(phone), { kind: "uncertain" });
  assert.deepEqual(await f.http.check(phone, verification, "123456"), { kind: "uncertain" }); assert.equal(calls, 2);
});
test("stalled send times out, aborts and never automatically sends again", async () => {
  let calls = 0, signal: AbortSignal | null | undefined;
  const f = fixture({ requestTimeoutMs: 10, transport: async (_, init) => { calls++; signal = init.signal; return new Promise(() => {}); } });
  assert.deepEqual(await f.http.start(phone), { kind: "uncertain" }); assert.equal(calls, 1); assert.equal(signal?.aborted, true);
});
test("body-read stall is bounded and reader cancellation runs", async () => {
  let canceled = false; const stream = new ReadableStream<Uint8Array>({ cancel() { canceled = true; } });
  const f = fixture({ requestTimeoutMs: 10, transport: async url => ({ status: 201, url, redirected: false, body: stream }) });
  assert.deepEqual(await f.http.check(phone, verification, "123456"), { kind: "uncertain" }); assert.equal(canceled, true);
});
test("oversized provider bodies are refused before proof parsing", async () => {
  const f = fixture({ transport: async url => response(url, data({ status: "approved", extra: "x".repeat(16_384) })) });
  assert.deepEqual(await f.http.check(phone, verification, "123456"), { kind: "uncertain" });
});
test("provider start rejection is failed and never retries or becomes sent", async () => {
  let calls = 0; const f = fixture({ transport: async url => { calls++; return response(url, { message: "private" }, 429); } });
  assert.deepEqual(await f.http.start(phone), { kind: "failed" }); assert.equal(calls, 1);
});
test("status mutation while body is awaited cannot turn unqualified200 start into201", async () => {
  let finish!: () => void;
  const reply = { status: 200, url: base + "/Verifications", redirected: false, body: new ReadableStream<Uint8Array>({
    start(controller) { finish = () => { controller.enqueue(Buffer.from(JSON.stringify(data()))); controller.close(); }; },
  }) };
  const f = fixture({ transport: async () => reply }); const pending = f.http.start(phone);
  await new Promise<void>(resolve => setImmediate(resolve)); reply.status = 201; finish();
  assert.deepEqual(await pending, { kind: "uncertain" });
});
test("response arriving after timeout is canceled and cannot resurrect send success", async () => {
  let finish!: (reply: TwilioVerifyHTTPReply) => void, canceled = false;
  const f = fixture({ requestTimeoutMs: 10, transport: () => new Promise(resolve => { finish = resolve; }) });
  assert.deepEqual(await f.http.start(phone), { kind: "uncertain" });
  finish({ status: 201, url: base + "/Verifications", redirected: false, body: new ReadableStream<Uint8Array>({ cancel() { canceled = true; } }) });
  await new Promise<void>(resolve => setImmediate(resolve)); assert.equal(canceled, true);
});
