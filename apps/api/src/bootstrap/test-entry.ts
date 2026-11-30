/**
 * Test-only sign-in for database tests (never imported by production code).
 *
 * The raw `/v1/auth/*` endpoints are refused, so a test signs a person in the way a browser does:
 * `POST /v1/account-entry/start`, then `POST /v1/account-entry/verify`. Everything inside the API
 * is the real thing: the entry routes, the database rate gate, the stored challenge, activation
 * and the committed session cookie. Only the external one-time-code provider is replaced, by one
 * that keeps the code it would have sent so the test can read it.
 */
import { randomInt } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { createAccountEntryRateGate } from "../platform/account-entry-rate-gate.ts";
import { ENTRY_RATE_ROUTES, type EntryRateRoute, type EntryRouteBudgets } from "../platform/account-entry-rate-limit.ts";
import type { AuthContext } from "../platform/session.ts";
import { composeAccountEntry, type AccountEntryProvider } from "./account-entry-service.ts";
import type { AuthOptions } from "./auth.ts";
import { deriveEntryRateSecret, type LocalEntryMount } from "./local-entry-runtime.ts";
import { createSessionServices } from "./session-services.ts";

export interface TestEntryOptions {
  pool: Pool;
  secret: string;
  publicOrigin: string;
  /** Attempts and sends allowed per phone, origin and signed-in person per minute. */
  rateMaximum?: number;
}

export interface TestEntry extends ReturnType<typeof createSessionServices> {
  /** Pass to `buildApp({ ..., entry })` so the account-entry routes are mounted. */
  entry: LocalEntryMount;
  /** The last code the provider "sent" to each phone. */
  codes: Map<string, string>;
  /** Starts entry for a phone and returns the challenge id the API answered with. */
  start(app: FastifyInstance, phone: string, flow?: "signin" | "signup"): Promise<string>;
  /** Start plus verify; returns the session cookie header value. */
  signIn(app: FastifyInstance, phone: string, flow?: "signin" | "signup"): Promise<string>;
}

/** The `name=value` pairs of a response's Set-Cookie headers, joined for a Cookie request header. */
export function cookieHeader(setCookie: string | string[] | undefined): string {
  return (Array.isArray(setCookie) ? setCookie : [setCookie ?? ""]).map((value) => value.split(";")[0]).join("; ");
}

export function createTestEntry(options: TestEntryOptions): TestEntry {
  const { pool, secret, publicOrigin } = options;
  const codes = new Map<string, string>();
  const sent = new Map<string, string>();
  const provider: AccountEntryProvider = {
    async sendOtp(binding) {
      const code = randomInt(0, 1_000_000).toString().padStart(6, "0");
      sent.set(binding.challengeId, code);
      codes.set(binding.phone, code);
      return "sent";
    },
    async verifyProof(binding, code) {
      if (sent.get(binding.challengeId) !== code) return { kind: "invalid" };
      return { kind: "verified", challengeId: binding.challengeId, flow: binding.flow, phone: binding.phone, existingUserId: binding.existingUserId };
    },
  };
  // The library's own code sender is never used: codes come only from the entry provider above.
  const otp = { sendOtp: async (): Promise<void> => { throw new Error("Legacy OTP delivery unavailable."); } };
  const authOptions: AuthOptions = Object.freeze({ pool, secret, publicOrigin, secureCookies: new URL(publicOrigin).protocol === "https:", otp });
  const sessions = createSessionServices(authOptions);
  const service = composeAccountEntry(authOptions, provider, Object.freeze({ now: () => new Date(), expiresInMs: 10 * 60_000, maxAttempts: 5, claimTtlMs: 120_000 }));
  const maximum = options.rateMaximum ?? 100_000;
  const budget = Object.freeze({ maximum, windowMs: 60_000 });
  const budgets = Object.freeze(Object.fromEntries(ENTRY_RATE_ROUTES.map((route) => [route, Object.freeze({ contact: budget, origin: budget, principal: budget })]))) as Readonly<Record<EntryRateRoute, EntryRouteBudgets>>;
  const rateSecret = deriveEntryRateSecret(secret);
  const entry: LocalEntryMount = Object.freeze({
    service,
    bindRateGate: (auth: AuthContext) => createAccountEntryRateGate({ pool, auth, secret: rateSecret, budgets }),
  });

  const headers = { host: new URL(publicOrigin).host, origin: publicOrigin, "content-type": "application/json" };
  const start: TestEntry["start"] = async (app, phone, flow = "signup") => {
    const response = await app.inject({ method: "POST", url: "/v1/account-entry/start", headers, payload: { flow, phone } });
    if (response.statusCode !== 200) throw new Error(`account-entry start ${phone}: ${response.statusCode} ${response.body}`);
    return (response.json() as { challengeId: string }).challengeId;
  };
  const signIn: TestEntry["signIn"] = async (app, phone, flow = "signup") => {
    codes.delete(phone);
    const challengeId = await start(app, phone, flow);
    const code = codes.get(phone);
    if (!code) throw new Error(`account-entry start ${phone}: no code was sent`);
    const verified = await app.inject({ method: "POST", url: "/v1/account-entry/verify", headers, payload: { challengeId, code } });
    const cookie = cookieHeader(verified.headers["set-cookie"]);
    if (verified.statusCode !== 200 || !/seats\.session_token=/.test(cookie)) throw new Error(`account-entry verify ${phone}: ${verified.statusCode} ${verified.body}`);
    return cookie;
  };
  return { ...sessions, entry, codes, start, signIn };
}
