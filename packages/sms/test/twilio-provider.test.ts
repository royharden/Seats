/** Protocol/fault tests use injected fake transports only. No provider/account
 * request, real credential, carrier receipt or callback-signature proof. */
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import type { SmsProvider, ProviderSubmit } from "../../domain/messaging/src/support.ts";
import { createTwilioProvider, type TwilioHttpRequest, type TwilioHttpTransport,
  type TwilioProviderConfig } from "../src/twilio-provider.ts";

const account = `AC${"a".repeat(32)}`;
const service = `MG${"b".repeat(32)}`;
const sid = `SM${"c".repeat(32)}`;
const secret = "public-synthetic-test-secret-only";
const keyId = "00000000-0000-4000-8000-000000000001";
const to = "+15555550123", from = "+15555550124";
const message = () => ({ clientRef: randomUUID(), to, body: "Synthetic test: café & plus + 🚌" });
function config(): TwilioProviderConfig {
  return { accountSid: account, credentials: { kind: "api-key", apiKeySid: `SK${"d".repeat(32)}`, apiKeySecret: secret },
    sender: { kind: "messaging-service", messagingServiceSid: service }, timeoutMs: 1000,
    statusCallbackUrl: "https://example.com/twilio/status?source=seats",
    submissionKey: { keyId, secret: new Uint8Array(32).fill(0x51) } };
}
async function submit(provider: SmsProvider, input: ProviderSubmit) {
  const witness = provider.prepareSubmission!(input);
  assert.ok(witness, "public synthetic key configured in this test");
  return provider.submit({ ...input, witness });
}
function resource(body: string, changes: Record<string, unknown> = {}) {
  return { sid, account_sid: account, status: "accepted", to, from: null, body,
    messaging_service_sid: service, direction: "outbound-api", error_code: null, ...changes };
}
function response(value: unknown, status = 201, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json; charset=utf-8", ...headers } });
}
function fake(reply: (request: TwilioHttpRequest) => Response | Promise<Response>) {
  const calls: { url: string; request: TwilioHttpRequest }[] = [];
  const transport: TwilioHttpTransport = async (url, request) => { calls.push({ url, request }); return reply(request); };
  return { calls, transport };
}
const lost = { kind: "lost_response" };
const created = (status: "accepted" | "delivered" | "failed" | "undelivered" | "unknown" = "accepted") =>
  ({ kind: "created", sid, status, providerTime: null });

test("what_bug_this_catches: the HTTP form/auth/endpoint drifts or local clientRef becomes invented idempotency", async () => {
  const input = message();
  const f = fake(() => response(resource(input.body)));
  const provider = createTwilioProvider(config(), f.transport);
  assert.deepEqual(await submit(provider, input), created());
  assert.equal(f.calls.length, 1);
  const { url, request } = f.calls[0]!;
  assert.equal(url, `https://api.twilio.com/2010-04-01/Accounts/${account}/Messages.json`);
  assert.equal(request.method, "POST");
  assert.equal(request.redirect, "error");
  assert.equal(request.credentials, "omit");
  assert.equal(request.cache, "no-store");
  assert.equal(request.referrerPolicy, "no-referrer");
  assert.equal(request.headers.Authorization, `Basic ${Buffer.from(`SK${"d".repeat(32)}:${secret}`).toString("base64")}`);
  assert.equal(request.headers["Content-Type"], "application/x-www-form-urlencoded");
  assert.equal(request.headers.Accept, "application/json");
  const form = new URLSearchParams(request.body);
  assert.deepEqual([...form.keys()].sort(), ["Body", "MessagingServiceSid", "StatusCallback", "To"]);
  assert.equal(form.get("To"), to); assert.equal(form.get("Body"), input.body);
  assert.equal(form.get("MessagingServiceSid"), service);
  assert.equal(form.get("StatusCallback"), "https://example.com/twilio/status?source=seats");
  assert.equal(request.body!.includes(input.clientRef), false);
  assert.equal(Object.keys(request.headers).some(name => /idempotency|client.ref/i.test(name)), false);
  assert.deepEqual(await provider.lookup(input.clientRef), null);
  assert.equal(f.calls.length, 1, "lookup must not scan To/From/date or claim a clientRef API exists");
});

test("what_bug_this_catches: From sender or account-token auth is silently replaced by service/API-key credentials", async () => {
  const input = message(), cfg = config();
  cfg.credentials = { kind: "auth-token", authToken: secret };
  cfg.sender = { kind: "phone", from }; delete cfg.statusCallbackUrl;
  const f = fake(() => response(resource(input.body, { status: "queued", from, messaging_service_sid: null })));
  assert.deepEqual(await submit(createTwilioProvider(cfg, f.transport), input), created());
  const req = f.calls[0]!.request;
  assert.equal(req.headers.Authorization, `Basic ${Buffer.from(`${account}:${secret}`).toString("base64")}`);
  assert.deepEqual([...new URLSearchParams(req.body).entries()], [["To", to], ["Body", input.body], ["From", from]]);
});

test("what_bug_this_catches: config or message objects mutate across an await and redirect the approved submit", async () => {
  const cfg = config(), input = message();
  const original = { ...input };
  let finish!: (value: Response) => void;
  const f = fake(() => new Promise<Response>(resolve => { finish = resolve; }));
  const provider = createTwilioProvider(cfg, f.transport);
  const result = submit(provider, input);
  cfg.accountSid = `AC${"e".repeat(32)}`; cfg.timeoutMs = 1;
  cfg.credentials = { kind: "auth-token", authToken: "mutated-test-secret" };
  cfg.sender = { kind: "phone", from: "+15555550999" };
  cfg.statusCallbackUrl = "https://example.net/mutated";
  input.to = "+15555550888"; input.body = "mutated"; input.clientRef = randomUUID();
  finish(response(resource(original.body)));
  assert.deepEqual(await result, created());
  assert.ok(f.calls[0]!.url.includes(account));
  const fields = new URLSearchParams(f.calls[0]!.request.body);
  assert.equal(fields.get("To"), original.to); assert.equal(fields.get("Body"), original.body);
  assert.equal(fields.get("MessagingServiceSid"), service);
});

test("what_bug_this_catches: callback URL normalization changes the exact URL later required by signature verification", async () => {
  const cfg = config(), input = message();
  cfg.statusCallbackUrl = "https://example.com:443/twilio/%2f?x=%2B";
  const f = fake(() => response(resource(input.body)));
  assert.deepEqual(await submit(createTwilioProvider(cfg, f.transport), input), created());
  assert.equal(new URLSearchParams(f.calls[0]!.request.body).get("StatusCallback"), cfg.statusCallbackUrl);
});

test("what_bug_this_catches: known-created/terminal/unknown status is discarded or promoted to accepted/delivered", async () => {
  const input = message();
  for (const status of ["accepted", "queued", "sending", "sent", "delivered"]) {
    const f = fake(() => response(resource(input.body, { status })));
    assert.deepEqual(await submit(createTwilioProvider(config(), f.transport), input), created(status === "delivered" ? "delivered" : "accepted"));
  }
  for (const status of ["failed", "undelivered"] as const) {
    const f = fake(() => response(resource(input.body, { status, error_code: 30001 })));
    assert.deepEqual(await submit(createTwilioProvider(config(), f.transport), input), created(status));
  }
  for (const status of ["scheduled", "canceled", "received", "receiving", "read", "", null]) {
    const f = fake(() => response(resource(input.body, { status })));
    assert.deepEqual(await submit(createTwilioProvider(config(), f.transport), input), created("unknown"), String(status));
    assert.equal(f.calls.length, 1);
  }
});

test("0354F1 what_bug_this_catches: service-selected short/alphanumeric SMS sender loses a known-created SID", async () => {
  const input = message();
  for (const from of ["123", "12345", "1234567", "SeatsRide", "Seats Ride", "Seats+Ride", "Seats-Ride", "Seats&Ride", "Seats_Ride", "Seats.Ride", "A1234567890", to]) {
    const f = fake(() => response(resource(input.body, { status: "queued", from })));
    assert.deepEqual(await submit(createTwilioProvider(config(), f.transport), input), created(), from);
    assert.equal(f.calls.length, 1);
  }
});

test("0354F1 what_bug_this_catches: allowing service short/alpha senders also admits malformed/non-SMS channel addresses", async () => {
  const input = message();
  for (const from of ["", " ", "12", "12345678", "A12345678901", "whatsapp:+15555550124", "rcs:Seats", "messenger:12345", "a@b", "Seats:Ride", "Séats", "Seats\nRide"]) {
    const f = fake(() => response(resource(input.body, { status: "queued", from })));
    assert.deepEqual(await submit(createTwilioProvider(config(), f.transport), input), lost, from);
    assert.equal(f.calls.length, 1);
  }
});

test("what_bug_this_catches: an unbound SID/account/service/recipient/body/source response authorizes the wrong message", async () => {
  const input = message();
  for (const changes of [
    { sid: "MOCK000001" }, { sid: "" }, { account_sid: `AC${"e".repeat(32)}` }, { account_sid: null },
    { to: "+15555550999" }, { body: "different" }, { direction: "inbound" },
    { messaging_service_sid: `MG${"f".repeat(32)}` }, { messaging_service_sid: null }, { from: "whatsapp:+15555550124" },
  ]) {
    const f = fake(() => response(resource(input.body, changes)));
    assert.deepEqual(await submit(createTwilioProvider(config(), f.transport), input), lost, JSON.stringify(changes));
  }
  const cfg = config(); cfg.sender = { kind: "phone", from };
  const f = fake(() => response(resource(input.body, { status: "queued", from: "+15555550999" })));
  assert.deepEqual(await submit(createTwilioProvider(cfg, f.transport), input), lost);
});

test("what_bug_this_catches: every HTTP error is fabricated as opt-out or invalid-number", async () => {
  const input = message();
  for (const [code, reason] of [[21610, "opted_out"], [21211, "invalid_number"]] as const) {
    const f = fake(() => response({ status: 400, code, message: "ignored potentially sensitive text" }, 400));
    assert.deepEqual(await submit(createTwilioProvider(config(), f.transport), input), { kind: "rejected", reason });
    assert.equal(f.calls.length, 1);
  }
  for (const [status, value] of [
    [400, { status: 400, code: 21614 }], [400, { status: 400, code: "21610" }], [400, { status: "400", code: 21610 }],
    [400, { status: 400, code: 21610, sid }], [401, { status: 401, code: 20003 }],
    [429, { status: 429, code: 20429 }], [500, { status: 500, code: 20500 }], [503, { status: 503, code: 21610 }],
  ] as const) {
    const f = fake(() => response(value, status));
    assert.deepEqual(await submit(createTwilioProvider(config(), f.transport), input), lost);
    assert.equal(f.calls.length, 1, "unknown/non-idempotent POST must never be auto retried");
  }
});

test("what_bug_this_catches: documented generic no-create rejection is collapsed into opt-out/invalid/unknown", async () => {
  const input = message();
  for (const status of [400, 401, 403, 404, 405, 422]) {
    const f = fake(() => response({ status, code: 20003, message: "ignored sensitive provider detail" }, status));
    assert.deepEqual(await submit(createTwilioProvider(config(), f.transport), input),
      { kind: "rejected", reason: "provider_rejected", httpStatus: status, providerCode: 20003 });
    assert.equal(f.calls.length, 1);
  }
  for (const status of [408, 429, 500, 502, 503, 504]) {
    const f = fake(() => response({ status, code: 20500, message: "unknown processing" }, status));
    assert.deepEqual(await submit(createTwilioProvider(config(), f.transport), input), lost);
    assert.equal(f.calls.length, 1);
  }
});

test("what_bug_this_catches: known-created SID or a real provider timestamp is thrown away/invented", async () => {
  const input = message();
  const f = fake(() => response(resource(input.body, { status: "failed", error_code: 30003,
    date_updated: "Tue, 01 Sep 2026 10:20:30 +0000" })));
  assert.deepEqual(await submit(createTwilioProvider(config(), f.transport), input),
    { kind: "created", sid, status: "failed", providerTime: new Date("2026-09-01T10:20:30Z") });
  const conflict = fake(() => response(resource(input.body, { error_code: 21610 })));
  assert.deepEqual(await submit(createTwilioProvider(config(), conflict.transport), input), created("unknown"));
  for (const date_updated of [undefined, null, "0", "now", "Tue, 32 Sep 2026 10:20:30 +0000", "Wed, 01 Sep 2026 10:20:30 +0000"]) {
    const invalid = fake(() => response(resource(input.body, { date_updated })));
    assert.deepEqual(await submit(createTwilioProvider(config(), invalid.transport), input), created());
  }
});

test("what_bug_this_catches: submission witness uses ambiguous framing, mutable key or wrong purpose", () => {
  const cfg = config(), input = message();
  input.clientRef = "11111111-2222-4333-8444-555555555555";
  const provider = createTwilioProvider(cfg, fake(() => response(null)).transport);
  const frame = [Buffer.from("Seats/provider/submission/v1\0", "utf8")];
  for (const field of [input.clientRef, account, "messaging-service", service, input.to, input.body]) {
    const bytes = Buffer.from(field, "utf8"), length = Buffer.alloc(4); length.writeUInt32BE(bytes.byteLength);
    frame.push(length, bytes);
  }
  const expected = { version: "v1", keyId, mac: createHmac("sha256", new Uint8Array(32).fill(0x51)).update(Buffer.concat(frame)).digest("hex") };
  assert.deepEqual(provider.prepareSubmission!(input), expected);
  cfg.submissionKey!.secret.fill(0);
  assert.deepEqual(provider.prepareSubmission!(input), expected, "constructor must capture key bytes, not retain mutable caller storage");
  assert.notEqual(provider.prepareSubmission!({ ...input, body: input.body + "x" })!.mac, expected.mac);
});

test("what_bug_this_catches: POST occurs without committed matching witness or missing key silently falls back", async () => {
  const input = message(), f = fake(() => response(resource(input.body)));
  const provider = createTwilioProvider(config(), f.transport);
  const proof = provider.prepareSubmission!(input)!;
  await assert.rejects(provider.submit(input), /Twilio submission witness unavailable/);
  await assert.rejects(provider.submit({ ...input, witness: { ...proof, mac: "0".repeat(64) } }), /Twilio submission witness unavailable/);
  await assert.rejects(provider.submit({ ...input, body: "changed", witness: proof }), /Twilio submission witness unavailable/);
  const cfg = config(); delete cfg.submissionKey;
  const missing = createTwilioProvider(cfg, f.transport);
  assert.equal(missing.prepareSubmission!(input), null);
  await assert.rejects(missing.submit({ ...input, witness: proof }), /Twilio submission witness unavailable/);
  assert.equal(await missing.fetchKnown!({ sid, clientRef: input.clientRef, witness: proof }), null);
  assert.equal(f.calls.length, 0);
});

test("what_bug_this_catches: known SID fetch is replaced with clientRef scan or current-recipient/body guesses", async () => {
  const input = message();
  const f = fake(() => response(resource(input.body, { status: "delivered" }), 200));
  const provider = createTwilioProvider(config(), f.transport);
  const proof = provider.prepareSubmission!(input)!;
  assert.deepEqual(await provider.fetchKnown!({ sid, clientRef: input.clientRef, witness: proof }),
    { sid, status: "delivered", providerTime: null });
  assert.equal(f.calls[0]!.url, `https://api.twilio.com/2010-04-01/Accounts/${account}/Messages/${sid}.json`);
  assert.equal(f.calls[0]!.request.method, "GET");
  assert.equal(f.calls[0]!.request.body, undefined);
  assert.equal(f.calls[0]!.request.headers["Content-Type"], undefined);
  assert.equal(await provider.lookup(input.clientRef), null);
  assert.equal(f.calls.length, 1);
  for (const changes of [{ sid: `SM${"e".repeat(32)}` }, { account_sid: `AC${"e".repeat(32)}` },
    { messaging_service_sid: `MG${"e".repeat(32)}` }, { to: "+15555550999" }, { body: "changed" }, { direction: "inbound" }]) {
    const changed = fake(() => response(resource(input.body, { status: "delivered", ...changes }), 200));
    assert.equal(await createTwilioProvider(config(), changed.transport).fetchKnown!({ sid, clientRef: input.clientRef, witness: proof }), null);
    assert.equal(changed.calls.length, 1);
  }
  const missing = fake(() => response({ status: 404, code: 20404, message: "deleted" }, 404));
  assert.equal(await createTwilioProvider(config(), missing.transport).fetchKnown!({ sid, clientRef: input.clientRef, witness: proof }), null);
  assert.equal(missing.calls.length, 1, "404 is unresolved, never a resend");
});

test("what_bug_this_catches: an empty/malformed/scalar/non-JSON/non-201 response fabricates acceptance", async () => {
  const input = message();
  const replies = [new Response("", { status: 201, headers: { "content-type": "application/json" } }),
    new Response("{bad", { status: 201, headers: { "content-type": "application/json" } }),
    response(null), response([]), response({}), response(201),
    response(resource(input.body), 200), response(resource(input.body), 202),
    response(resource(input.body), 201, { "content-type": "text/plain" })];
  for (const reply of replies) {
    const f = fake(() => reply);
    assert.deepEqual(await submit(createTwilioProvider(config(), f.transport), input), lost);
    assert.equal(f.calls.length, 1);
  }
});

test("what_bug_this_catches: request deadline does not cover an unresponsive transport/late response", { timeout: 1000 }, async () => {
  const input = message(), cfg = config(); cfg.timeoutMs = 15;
  let resolveLate!: (value: Response) => void, cancelled = false;
  const f = fake(() => new Promise<Response>(resolve => { resolveLate = resolve; }));
  assert.deepEqual(await submit(createTwilioProvider(cfg, f.transport), input), lost);
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0]!.request.signal.aborted, true);
  const late = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
  resolveLate(new Response(late, { status: 201, headers: { "content-type": "application/json" } }));
  await setImmediate();
  assert.equal(cancelled, true, "late body must be discarded without an extra request");
  assert.equal(f.calls.length, 1);
});

test("what_bug_this_catches: headers arrive but a hanging response body holds the worker past its deadline", { timeout: 1000 }, async () => {
  const input = message(), cfg = config(); cfg.timeoutMs = 15;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
  const f = fake(() => new Response(stream, { status: 201, headers: { "content-type": "application/json" } }));
  assert.deepEqual(await submit(createTwilioProvider(cfg, f.transport), input), lost);
  assert.equal(cancelled, true); assert.equal(f.calls[0]!.request.signal.aborted, true);
  assert.equal(f.calls.length, 1);
});

test("what_bug_this_catches: arbitrarily large/malformed UTF-8 provider bodies exhaust memory or become accepted", async () => {
  const input = message();
  const replies = [response({ ...resource(input.body), noise: "x".repeat(65536) }),
    new Response(new Uint8Array([0xc3, 0x28]), { status: 201, headers: { "content-type": "application/json" } }),
    response(resource(input.body), 201, { "content-length": "999999999" }),
    response(resource(input.body), 201, { "content-length": "not-a-length" })];
  for (const reply of replies) {
    const f = fake(() => reply);
    assert.deepEqual(await submit(createTwilioProvider(config(), f.transport), input), lost);
    assert.equal(f.calls.length, 1);
  }
});

test("what_bug_this_catches: transport/body failures expose credentials, phone, body or provider error text", async () => {
  const input = message(), sensitive = `${secret} ${to} ${input.body}`;
  const transport: TwilioHttpTransport = async () => { throw new Error(sensitive); };
  assert.deepEqual(await submit(createTwilioProvider(config(), transport), input), lost);
  const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.error(new Error(sensitive)); } });
  const f = fake(() => new Response(stream, { status: 201, headers: { "content-type": "application/json" } }));
  assert.deepEqual(await submit(createTwilioProvider(config(), f.transport), input), lost);
});

test("what_bug_this_catches: invalid config/input reaches transport or raw validation errors contain secrets", async () => {
  const input = message(), f = fake(() => response(resource(input.body)));
  const invalidConfigs: unknown[] = [null, {}, { ...config(), accountSid: `${account}/../other` },
    { ...config(), timeoutMs: 0 }, { ...config(), timeoutMs: 60001 }, { ...config(), timeoutMs: Infinity },
    { ...config(), credentials: { kind: "api-key", apiKeySid: "bad", apiKeySecret: secret } },
    { ...config(), sender: { kind: "phone", from: "15555550124" } },
    { ...config(), statusCallbackUrl: `https://user:${secret}@example.com/callback` },
    { ...config(), statusCallbackUrl: "http://example.com/callback" },
    { ...config(), statusCallbackUrl: "https://bad_host.example.com/callback" },
    { ...config(), statusCallbackUrl: "https://example.com/callback#fragment" }];
  for (const cfg of invalidConfigs) assert.throws(() => createTwilioProvider(cfg as TwilioProviderConfig, f.transport),
    (error: unknown) => error instanceof Error && error.message === "Twilio provider configuration invalid");
  assert.throws(() => createTwilioProvider({ get accountSid() { throw new Error(secret); } } as unknown as TwilioProviderConfig, f.transport),
    (error: unknown) => error instanceof Error && error.message === "Twilio provider configuration invalid");
  const provider = createTwilioProvider(config(), f.transport);
  for (const bad of [null, { ...input, clientRef: "../../other" }, { ...input, to: "15555550123" },
    { ...input, body: "" }, { ...input, body: "x".repeat(1601) }, { ...input, body: "\ud800" }, { ...input, body: "\udfff" }]) {
    await assert.rejects(provider.submit(bad as ReturnType<typeof message>),
      (error: unknown) => error instanceof Error && error.message === "Twilio submission input invalid");
  }
  await assert.rejects(provider.lookup("not-a-client-reference"), /Twilio lookup input invalid/);
  await assert.rejects(provider.submit({ ...input, get body(): string { throw new Error(secret); } }),
    (error: unknown) => error instanceof Error && error.message === "Twilio submission input invalid");
  assert.equal(f.calls.length, 0);
});
