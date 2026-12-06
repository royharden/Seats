/** Chooses the outbound text provider from configuration (P2). The sink stays the default;
 * Twilio is built only when SMS_PROVIDER=twilio and every required value is well-formed.
 * This is the only place that reads the SMS environment names; twilio-provider.ts reads none.
 * Selection supplies no send permission: consent, STOP, quiet hours and the one-attempt claim
 * run in the worker's claim transaction before any provider is called. */
import { createHash } from "node:crypto";
import { ConfigError, loadSmsConfig, realPhonesAllowed } from "../../shared/src/config.ts";
import type { SmsProvider } from "../../domain/messaging/src/support.ts";
import { createTwilioProvider, type TwilioHttpTransport } from "./twilio-provider.ts";

/** P4's provisional status route. Reconcile with P4 at merge if the path changes. */
export const TWILIO_STATUS_CALLBACK_PATH = "/v1/sms/twilio/status";
const TWILIO_TIMEOUT_MS = 10_000;

export type SelectedSmsProvider =
  | { kind: "sink" }
  | { kind: "twilio"; provider: SmsProvider; witnessKeyId: string; witnessKey: Uint8Array };

/** A stable UUID-shaped label for a witness key, so stored witnesses name the key that made
 * them without storing it. One-way: the key cannot be recovered from the label. */
export function submissionWitnessKeyId(key: Uint8Array): string {
  const hex = createHash("sha256").update("Seats/sms/submission-witness-key-id/v1\0").update(key).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function statusCallbackUrl(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const base = env.SMS_WEBHOOK_PUBLIC_URL; // Owned by P4; absent means no status callback.
  if (base === undefined || base === "") return undefined;
  let url: URL;
  try { url = new URL(base); } catch { throw new ConfigError("SMS_WEBHOOK_PUBLIC_URL is not a URL"); }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new ConfigError("SMS_WEBHOOK_PUBLIC_URL must be a plain https base URL");
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}${TWILIO_STATUS_CALLBACK_PATH}`;
}

/** P8 destination policy for ride texts (notices and reminders): real-format numbers only when
 * texts go through the real provider AND P3's real-phone switch is on. Otherwise 555-only. */
export function realDestinationsAllowed(env: Readonly<Record<string, string | undefined>>): boolean {
  return loadSmsConfig(env).provider === "twilio" && realPhonesAllowed(env);
}

export function selectSmsProvider(env: Readonly<Record<string, string | undefined>>,
  transport?: TwilioHttpTransport): SelectedSmsProvider {
  const config = loadSmsConfig(env);
  if (config.provider === "sink") return { kind: "sink" };
  const witnessKey = Buffer.from(config.submissionWitnessKey, "hex");
  const witnessKeyId = submissionWitnessKeyId(witnessKey);
  const callback = statusCallbackUrl(env);
  const provider = createTwilioProvider({
    accountSid: config.accountSid,
    credentials: { kind: "auth-token", authToken: config.authToken },
    sender: { kind: "messaging-service", messagingServiceSid: config.messagingServiceSid },
    timeoutMs: TWILIO_TIMEOUT_MS,
    ...(callback ? { statusCallbackUrl: callback } : {}),
    submissionKey: { keyId: witnessKeyId, secret: witnessKey },
  }, transport);
  return { kind: "twilio", provider, witnessKeyId, witnessKey };
}
