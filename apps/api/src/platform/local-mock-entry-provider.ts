/** EXTERNAL PROVIDER SIMULATION ONLY. No internal auth/DB/session/ACK success is mocked here. */
import { createHash, randomInt, timingSafeEqual } from "node:crypto";
import type { EntryBinding, EntryProof } from "../../../../packages/domain/auth/src/entry-challenge-store.ts";

export interface MockSinkReply {
  readonly status: number; readonly redirected: boolean; readonly url: string;
  json(): Promise<unknown>;
}
export interface LocalMockProviderOptions {
  /** Must come from actual server configuration, never a request/DTO. Production refuses. */
  readonly environment: "development" | "test";
  readonly sinkURL: string;
  readonly now: () => Date;
  readonly capacity: number;
  /** Explicit fictional NANP 555-0100..0199 fixture contacts only. No real-number escape hatch. */
  readonly syntheticPhones: readonly string[];
  /** REQUIRED injected bounded transport. No global fetch/network/default transport is selected. */
  readonly transport: (url: string, init: Readonly<RequestInit>) => Promise<MockSinkReply>;
}
interface RecordState {
  readonly binding: Readonly<EntryBinding>; readonly fingerprint: string; readonly expires: number;
  state: "pending" | "sent" | "failed" | "uncertain"; digest: Buffer | null;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FICTIONAL = /^\+1[2-9][0-9]{2}55501[0-9]{2}$/;
/** Where the mock sink may live: loopback, or the Compose service named `sink` on the stack's own
 * private bridge network (infra/local/compose.yaml), which is how the API container reaches it. */
export const LOCAL_SINK_HOSTS: readonly string[] = ["127.0.0.1", "[::1]", "sink"];
function endpoint(value: string): string {
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || !LOCAL_SINK_HOSTS.includes(url.hostname)
      || url.pathname !== "/messages" || url.username || url.password || url.search || url.hash) throw new Error();
    return url.href;
  } catch { throw new Error("Local mock sink configuration unavailable."); }
}
function capture(value: Readonly<EntryBinding>, allowed: ReadonlySet<string>): Readonly<EntryBinding> | null {
  if (!value) return null;
  const b = { challengeId: value.challengeId, flow: value.flow, phone: value.phone,
    existingUserId: value.existingUserId, requestOtp: value.requestOtp,
    allowAccountCreation: value.allowAccountCreation, expiresAt: value.expiresAt };
  if (typeof b.challengeId !== "string" || !UUID.test(b.challengeId)
    || !["signin", "signup"].includes(b.flow) || typeof b.phone !== "string" || !allowed.has(b.phone)
    || b.existingUserId !== null && (typeof b.existingUserId !== "string" || !UUID.test(b.existingUserId))
    || b.requestOtp !== (b.flow === "signup" || b.existingUserId !== null)
    || b.allowAccountCreation !== (b.flow === "signup" && b.existingUserId === null)
    || typeof b.expiresAt !== "string" || !/(Z|[+-]\d{2}(?::?\d{2})?)$/.test(b.expiresAt)
    || !Number.isFinite(Date.parse(b.expiresAt))) return null;
  // PostgreSQL renders the same stored instant with a space/+00 spelling.
  // Bind its canonical value so a real SQL roundtrip cannot invalidate an OTP;
  // a genuinely different expiry still changes the immutable fingerprint.
  return Object.freeze({...b,expiresAt:new Date(b.expiresAt).toISOString()});
}
const fingerprint = (b: Readonly<EntryBinding>) => JSON.stringify([
  b.challengeId, b.flow, b.phone, b.existingUserId, b.requestOtp, b.allowAccountCreation, b.expiresAt,
]);
const digest = (binding: string, code: string) => createHash("sha256").update(JSON.stringify([binding, code])).digest();

/** Volatile bounded Map models this simulated external OTP provider ONLY. Process restart loses
 * provider proofs; actual canonical store must still own attempts/claims/consumption/identity/COMMIT.
 * No public verification route, cookie, raw OTP bypass, account lookup, log or background timer. */
export function createLocalMockEntryProvider(options: LocalMockProviderOptions) {
  if (!options || !["development", "test"].includes(options.environment)
    || typeof options.now !== "function" || typeof options.transport !== "function"
    || !Number.isSafeInteger(options.capacity) || options.capacity < 1
    || !Array.isArray(options.syntheticPhones) || options.syntheticPhones.length === 0
    || options.syntheticPhones.some(p => typeof p !== "string" || !FICTIONAL.test(p))
    || new Set(options.syntheticPhones).size !== options.syntheticPhones.length) throw new Error("Local mock provider configuration unavailable.");
  const url = endpoint(options.sinkURL), now = options.now, transport = options.transport, capacity = options.capacity;
  const phones = new Set(options.syntheticPhones), records = new Map<string, RecordState>();
  const time = () => { const date = now(); if (!(date instanceof Date) || !Number.isFinite(date.getTime())) throw new Error(); return date.getTime(); };
  // Validate the explicit clock at construction, then again at every boundary.
  try { time(); } catch { throw new Error("Local mock clock unavailable."); }
  function purge(at: number) { for (const [id, entry] of records) if (entry.expires <= at) records.delete(id); }
  return {
    async sendOtp(input: Readonly<EntryBinding>): Promise<"sent" | "failed" | "uncertain"> {
      let entry: RecordState | undefined;
      try {
        const b = capture(input, phones), at = time(); purge(at);
        if (!b || !b.requestOtp || Date.parse(b.expiresAt) <= at) return "failed";
        const key = fingerprint(b), existing = records.get(b.challengeId);
        if (existing) return existing.fingerprint !== key ? "failed" : existing.state === "pending" ? "uncertain" : existing.state;
        if (records.size >= capacity) return "failed";
        const code = randomInt(0, 1_000_000).toString().padStart(6, "0");
        entry = { binding: b, fingerprint: key, expires: Date.parse(b.expiresAt), state: "pending", digest: digest(key, code) };
        records.set(b.challengeId, entry);
        const response = await transport(url, Object.freeze({ method: "POST", redirect: "error", credentials: "omit",
          cache: "no-store", referrerPolicy: "no-referrer", headers: Object.freeze({ "content-type": "application/json" }),
          body: JSON.stringify({ channel: "sms", to: b.phone, delivery: "mock", purpose: "account-entry",
            challengeId: b.challengeId, body: `MOCK OTP — synthetic local fixture only: ${code}` }),
        }));
        // Never follow/retry redirects. Unexpected URL/ack is uncertain, never a usable proof.
        if (response.redirected || response.url !== url) entry.state = "uncertain";
        else if (response.status !== 201) entry.state = response.status >= 400 && response.status < 500 ? "failed" : "uncertain";
        else {
          const ack: unknown = await response.json();
          entry.state = !!ack && typeof ack === "object" && "delivery" in ack && ack.delivery === "mock"
            && "id" in ack && typeof ack.id === "string" && UUID.test(ack.id) ? "sent" : "uncertain";
        }
        const after = time(); purge(after);
        if (records.get(b.challengeId) !== entry || after >= entry.expires) { entry.digest = null; return "failed"; }
        if (entry.state !== "sent") entry.digest = null;
        return entry.state;
      } catch {
        if (entry) { entry.state = "uncertain"; entry.digest = null; return "uncertain"; }
        return "failed";
      }
    },
    async verifyProof(input: Readonly<EntryBinding>, code: string): Promise<EntryProof> {
      try {
        const b = capture(input, phones), at = time(); purge(at);
        if (!b || !b.requestOtp || Date.parse(b.expiresAt) <= at || typeof code !== "string" || !/^[0-9]{6}$/.test(code)) return { kind: "invalid" };
        const entry = records.get(b.challengeId), key = fingerprint(b);
        if (!entry || entry.fingerprint !== key || entry.state === "failed") return { kind: "invalid" };
        if (entry.state !== "sent" || !entry.digest) return { kind: "uncertain" };
        if (!timingSafeEqual(entry.digest, digest(key, code))) return { kind: "invalid" };
        return { kind: "verified", challengeId: b.challengeId, flow: b.flow, phone: b.phone, existingUserId: b.existingUserId };
      } catch { return { kind: "uncertain" }; }
    },
  };
}
