/** P3: sign-in provider selection, the phone-policy switch and the local-real refusals.
 * Injected SQL rows and injected fetch only: no database, no network, no real account or number. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Pool } from "pg";
import { loadTwilioVerifyConfig, otpProviderOf, realPhonesAllowed, signInPhonePattern } from "@seats/shared";
import type { EntryBinding } from "../../../../packages/domain/auth/src/entry-challenge-store.ts";
import { SEED_DEFAULTS, seedWard } from "../../../../infra/local/src/seed-ward.ts";
import { createVerifyEntryRuntime } from "./verify-entry-runtime.ts";

// Obviously fake values. 211 is not an assignable area code, so REAL_FORMAT belongs to nobody.
const ACCOUNT = "AC" + "0".repeat(32), TOKEN = "0".repeat(31) + "1", SERVICE = "VA" + "0".repeat(32), VERIFICATION = "VE" + "0".repeat(32);
const REAL_FORMAT = "+12112345678", FICTIONAL = "+12025550101";
const VERIFY_ENV = { SEATS_ENV: "local", OTP_PROVIDER: "twilio-verify", TWILIO_ACCOUNT_SID: ACCOUNT, TWILIO_AUTH_TOKEN: TOKEN, TWILIO_VERIFY_SERVICE_SID: SERVICE };
const ID = "a3000000-0000-4000-8000-000000000001", CLAIM = "a3000000-0000-4000-8000-000000000002", NEXT = "a3000000-0000-4000-8000-000000000003";
const expiry = new Date(Date.parse("2026-12-05T12:00:00Z") + 60_000).toISOString();
const binding = (phone = REAL_FORMAT): EntryBinding => ({ challengeId: ID, flow: "signup", phone, existingUserId: null, requestOtp: true, allowAccountCreation: true, expiresAt: expiry });
const budget = { contact: { maximum: 4, windowMs: 60000 }, origin: { maximum: 8, windowMs: 60000 }, principal: { maximum: 4, windowMs: 60000 } };
const policyJSON = JSON.stringify({ mode: "local-mock", sinkURL: "http://127.0.0.1:20299/messages", syntheticPhones: [FICTIONAL], capacity: 2, timeoutMs: 100,
  maxAckBytes: 256, expiresInMs: 60000, maxAttempts: 3, claimTtlMs: 10000, budgets: { "phone-start": budget, "phone-verify": budget, "email-start": budget, "email-verify": budget } });

/** The account-entry challenge row and the Verify journal row, as the adapter's labelled SQL sees them. */
function fixture() {
  const state = { stage: "delivery-claimed", claim: CLAIM, delivery: null as unknown, check: "idle" as unknown, sid: null as unknown };
  const calls: { url: string; init: RequestInit }[] = [];
  const pool = { async connect() { return {
    async query(sql: string, params: readonly unknown[] = []) {
      const label = sql.match(/\/\* verify-provider:([^ ]+) \*\//)?.[1];
      if (label === "role") return { rows: [{ actor: "seats_app", login: "seats_app", isolation: "read committed" }] };
      if (sql.includes("seats_lock_entry_challenges")) return { rows: [{ locked: true }] };
      if (label === "current") return { rows: params[1] !== state.stage ? [] : [{ challenge_id: ID, flow: "signup", normalized_phone: REAL_FORMAT,
        existing_user_id: null, request_otp: true, allow_account_creation: true, expires_at: expiry, claim_id: state.claim }] };
      if (label === "identity") return { rows: [] };
      if (label === "reserve-send") { state.delivery = "pending"; return { rows: [{ challenge_id: ID }] }; }
      if (label === "finish-send") { state.delivery = params[6]; state.sid = params[7]; return { rows: [{ challenge_id: ID }] }; }
      if (label === "reserve-check") { state.check = "pending"; return { rows: [{ verification_sid: state.sid }] }; }
      if (label === "finish-check") { state.check = params[7]; return { rows: [{ challenge_id: ID }] }; }
      return { rows: [] }; // BEGIN / COMMIT / ROLLBACK
    },
    release() {},
  }; } } as unknown as Pool;
  const fetcher = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return { status: 201, url, redirected: false, body: new Response(JSON.stringify({ sid: VERIFICATION, account_sid: ACCOUNT, service_sid: SERVICE,
      to: REAL_FORMAT, channel: "sms", status: url.endsWith("/Verifications") ? "pending" : "approved" })).body };
  }) as unknown as typeof fetch;
  const input = { pool, clock: { now: () => new Date("2026-12-05T12:00:00Z") }, policyJSON, verify: loadTwilioVerifyConfig(VERIFY_ENV), listenHost: "127.0.0.1", fetch: fetcher,
    config: { environment: "local" as const, authSecret: "P3 fixture secret used only in this focused test", publicBaseUrl: "http://127.0.0.1:20201" } };
  return { state, calls, input };
}

test("default is the local mock and the 555-only rule; only OTP_PROVIDER=twilio-verify lifts it", () => {
  for (const env of [{}, { OTP_PROVIDER: "" }, { OTP_PROVIDER: "local" }]) {
    assert.equal(otpProviderOf(env), "local"); assert.equal(realPhonesAllowed(env), false);
    assert.equal(signInPhonePattern(env).test(FICTIONAL), true); assert.equal(signInPhonePattern(env).test(REAL_FORMAT), false);
  }
  assert.equal(otpProviderOf(VERIFY_ENV), "twilio-verify"); assert.equal(realPhonesAllowed(VERIFY_ENV), true);
  assert.equal(signInPhonePattern(VERIFY_ENV).test(REAL_FORMAT), true);
  for (const foreign of ["+442079460000", "+1211234567", "+11112345678"]) assert.equal(signInPhonePattern(VERIFY_ENV).test(foreign), false);
  assert.throws(() => otpProviderOf({ OTP_PROVIDER: "twilio" }), /OTP_PROVIDER must be local or twilio-verify/);
});

test("the ward seed refuses a non-555 leader phone by default and accepts a real-format one only with the real provider", async () => {
  // Every refusal below happens before the seed opens a connection; the URL is never contacted.
  const ownerUrl = "postgres://unused:unused@127.0.0.1:1/unused";
  await assert.rejects(seedWard(ownerUrl, { ...SEED_DEFAULTS, leaderPhone: REAL_FORMAT }), /fictional \+1NXX55501XX/);
  await assert.rejects(seedWard(ownerUrl, { ...SEED_DEFAULTS, leaderPhone: REAL_FORMAT }, { OTP_PROVIDER: "local" }), /fictional \+1NXX55501XX/);
  await assert.rejects(seedWard(ownerUrl, { ...SEED_DEFAULTS, leaderPhone: "+442079460000" }, VERIFY_ENV), /US number in \+1NXXNXXXXXX form/);
  // Accepted: the phone check passes and the next check (birth date) is the one that refuses.
  await assert.rejects(seedWard(ownerUrl, { ...SEED_DEFAULTS, leaderPhone: REAL_FORMAT, leaderBirthDate: "not-a-date" }, VERIFY_ENV), /birth date must be YYYY-MM-DD/);
});

test("twilio-verify config fails closed naming the variable, never a value", () => {
  assert.deepEqual(loadTwilioVerifyConfig(VERIFY_ENV), { accountSid: ACCOUNT, authToken: TOKEN, serviceSid: SERVICE });
  for (const key of ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_VERIFY_SERVICE_SID"] as const) {
    assert.throws(() => loadTwilioVerifyConfig({ ...VERIFY_ENV, [key]: undefined }), new RegExp(`^ConfigError: ${key} is required$`));
    assert.throws(() => loadTwilioVerifyConfig({ ...VERIFY_ENV, [key]: "private-malformed-value" }), (error: Error) =>
      error.message === `${key} is not well-formed` && !error.message.includes("private"));
  }
});

test("twilio-verify sends the Verify start and check calls with the account auth and accepts a real-format number", async () => {
  const f = fixture(), runtime = createVerifyEntryRuntime(f.input);
  assert.equal(typeof runtime.entry.service.begin, "function"); assert.equal(typeof runtime.sessionResolver.current, "function");
  assert.equal(await runtime.provider.sendOtp(binding()), "sent");
  f.state.stage = "verification-claimed"; f.state.claim = NEXT;
  assert.deepEqual(await runtime.provider.verifyProof(binding(), "123456"), { kind: "verified", challengeId: ID, flow: "signup", phone: REAL_FORMAT, existingUserId: null });
  assert.equal(f.calls.length, 2);
  const [start, check] = f.calls as [typeof f.calls[number], typeof f.calls[number]];
  const authorization = "Basic " + Buffer.from(`${ACCOUNT}:${TOKEN}`).toString("base64");
  assert.equal(start.url, `https://verify.twilio.com/v2/Services/${SERVICE}/Verifications`);
  assert.equal(check.url, `https://verify.twilio.com/v2/Services/${SERVICE}/VerificationCheck`);
  for (const call of [start, check]) {
    assert.equal(call.init.method, "POST"); assert.equal(call.init.redirect, "error");
    const headers = call.init.headers as Record<string, string>;
    assert.equal(headers.authorization, authorization); assert.equal(headers["content-type"], "application/x-www-form-urlencoded");
  }
  assert.deepEqual(Object.fromEntries(new URLSearchParams(String(start.init.body))), { To: REAL_FORMAT, Channel: "sms" });
  assert.deepEqual(Object.fromEntries(new URLSearchParams(String(check.init.body))), { VerificationSid: VERIFICATION, Code: "123456" });
  // A number outside +1NXXNXXXXXX never reaches the provider.
  assert.equal(await runtime.provider.sendOtp(binding("+442079460000")), "failed");
  assert.deepEqual(await runtime.provider.verifyProof(binding("+442079460000"), "123456"), { kind: "invalid" });
  assert.equal(f.calls.length, 2);
});

test("local-real refuses a non-loopback listen address, and production stays refused", () => {
  for (const listenHost of ["0.0.0.0", "::", "192.168.1.20", ""]) {
    const f = fixture();
    assert.throws(() => createVerifyEntryRuntime({ ...f.input, listenHost }), /API_HOST must be a loopback address/); assert.equal(f.calls.length, 0);
  }
  const f = fixture();
  assert.throws(() => createVerifyEntryRuntime({ ...f.input, config: { ...f.input.config, environment: "production" } }), /SEATS_ENV must be local/);
  assert.throws(() => loadTwilioVerifyConfig({ ...VERIFY_ENV, SEATS_ENV: "production" }), /refused in production/);
});
