/** Local-real account entry: the same canonical composition as local-entry-runtime.ts, with Twilio
 * Verify as the EXTERNAL code provider instead of the mock sink. Selected only by
 * OTP_PROVIDER=twilio-verify (main.ts). Local or test environment and a loopback listener only;
 * production stays refused. Code lifetime, attempts and rate budgets still come from the explicit
 * entry policy JSON, so this path changes no sign-in rule; its sink and 555 list are not used. */
import type { Clock, RuntimeConfig, TwilioVerifyConfig } from "@seats/shared";
import { REAL_US_PHONE, isLoopbackListenHost } from "@seats/shared";
import type { Pool } from "pg";
import type { EntryBinding, EntryProof } from "../../../../packages/domain/auth/src/entry-challenge-store.ts";
import type { AuthContext } from "../platform/session.ts";
import { createAccountEntryRateGate } from "../platform/account-entry-rate-gate.ts";
import { createTwilioVerifyEntryProvider } from "../platform/twilio-verify-entry-provider.ts";
import type { AuthOptions } from "./auth.ts";
import { composeAccountEntry, type AccountEntryProvider } from "./account-entry-service.ts";
import { deriveEntryRateSecret, parseLocalEntryPolicy, type LocalEntryMount } from "./local-entry-runtime.ts";
import { createSessionServices } from "./session-services.ts";

const CODE_LENGTH = 6;
const VERIFY_REQUEST_TIMEOUT_MS = 10_000;
const unavailable = (reason: string) => new Error(`Verify account entry unavailable: ${reason}.`);

/** main.ts calls this before it reads any Twilio setting, so a non-loopback start names the real cause. */
export function assertLoopbackListen(listenHost: string): void {
  if (!isLoopbackListenHost(listenHost)) throw unavailable("API_HOST must be a loopback address (127.0.0.1)");
}

export function createVerifyEntryRuntime(input: {
  pool: Pool; clock: Clock; config: Pick<RuntimeConfig, "environment" | "authSecret" | "publicBaseUrl">;
  policyJSON: string; verify: TwilioVerifyConfig; listenHost: string; fetch: typeof fetch;
}) {
  const { pool, clock } = input, now = clock.now.bind(clock), secret = input.config.authSecret, publicOrigin = input.config.publicBaseUrl;
  if (input.config.environment !== "local" && input.config.environment !== "test") throw unavailable("SEATS_ENV must be local");
  // In Compose the API listens on 0.0.0.0 inside its container, so this path runs as host processes
  // (infra/local/src/host-stack.ts), which bind 127.0.0.1.
  assertLoopbackListen(input.listenHost);
  if (!pool || typeof pool.connect !== "function" || typeof input.fetch !== "function") throw unavailable("configuration");
  const policy = parseLocalEntryPolicy(input.policyJSON), rateSecret = deriveEntryRateSecret(secret);
  const origin = new URL(publicOrigin);
  if (!["http:", "https:"].includes(origin.protocol) || origin.origin !== publicOrigin) throw unavailable("configuration");
  const fetcher = input.fetch;
  const verify = createTwilioVerifyEntryProvider({
    pool, accountSid: input.verify.accountSid, serviceSid: input.verify.serviceSid,
    credential: { kind: "account-token", authToken: input.verify.authToken },
    codeLength: CODE_LENGTH, requestTimeoutMs: VERIFY_REQUEST_TIMEOUT_MS,
    transport: (url, init) => fetcher(url, init),
  });
  // Phone policy for the real provider: US numbers in +1NXXNXXXXXX form, nothing else reaches Twilio.
  const provider: AccountEntryProvider = Object.freeze({
    async sendOtp(binding: Readonly<EntryBinding>) { return REAL_US_PHONE.test(binding?.phone) ? verify.sendOtp(binding) : "failed" as const; },
    async verifyProof(binding: Readonly<EntryBinding>, code: string): Promise<EntryProof> {
      return REAL_US_PHONE.test(binding?.phone) ? verify.verifyProof(binding, code) : { kind: "invalid" };
    },
  });
  const otp = Object.freeze({ async sendOtp(_phone: string, _code: string): Promise<void> { throw new Error("Legacy OTP delivery unavailable."); } });
  const options: AuthOptions = Object.freeze({ pool, secret, publicOrigin, secureCookies: origin.protocol === "https:", otp });
  const sessions = createSessionServices(options);
  const service = composeAccountEntry(options, provider, Object.freeze({ now, expiresInMs: policy.expiresInMs, maxAttempts: policy.maxAttempts, claimTtlMs: policy.claimTtlMs }));
  const entry: LocalEntryMount = Object.freeze({ service, bindRateGate: (auth: AuthContext) => createAccountEntryRateGate({ pool, auth, secret: rateSecret, budgets: policy.budgets }) });
  return Object.freeze({ ...sessions, entry, provider });
}
