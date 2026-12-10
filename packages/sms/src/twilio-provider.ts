/** Twilio Programmable Messaging (US api.twilio.com) source adapter.
 * No configuration lookup, activation, credential read, logging or background work.
 * Official contracts checked 2026-10-18:
 * https://www.twilio.com/docs/messaging/api/message-resource
 * https://www.twilio.com/docs/usage/requests-to-twilio
 * https://www.twilio.com/docs/usage/twilios-response
 * https://www.twilio.com/docs/api/errors/20500
 * https://www.twilio.com/docs/api/errors/21610
 * https://www.twilio.com/docs/api/errors/21211
 *
 * A successful creation receipt does not establish delivery. An unknown POST
 * outcome is not retried. The documented Messages API has no clientRef fetch
 * contract; lookup returns null, requiring verified callbacks/operator evidence.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { KnownProviderSubmission, ProviderResourceReceipt, ProviderResourceStatus, ProviderSubmissionWitness,
  ProviderSubmit, SmsProvider, SubmitOutcome } from "../../domain/messaging/src/support.ts";

export type TwilioCredentials =
  | { kind: "api-key"; apiKeySid: string; apiKeySecret: string }
  | { kind: "auth-token"; authToken: string };
export type TwilioSender =
  | { kind: "messaging-service"; messagingServiceSid: string }
  | { kind: "phone"; from: string };
export interface TwilioProviderConfig {
  accountSid: string;
  credentials: TwilioCredentials;
  sender: TwilioSender;
  /** Explicit local whole-request budget, including response body, 1..60000ms. */
  timeoutMs: number;
  /** Optional configured endpoint; its authentic signature handler is separate. */
  statusCallbackUrl?: string;
  /** Provisional explicit external custody. No key/default/environment lookup.
   * A factory without this binding cannot prepare or submit a real message. */
  submissionKey?: { keyId: string; secret: Uint8Array };
}

export interface TwilioHttpRequest {
  readonly method: "POST" | "GET";
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly signal: AbortSignal;
  readonly redirect: "error";
  readonly credentials: "omit";
  readonly cache: "no-store";
  readonly referrerPolicy: "no-referrer";
}
/** Trusted transport seam. Production default is one native fetch invocation. */
export type TwilioHttpTransport = (url: string, request: TwilioHttpRequest) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  body: ReadableStream<Uint8Array> | null;
}>;

const ACCOUNT = /^AC[0-9a-fA-F]{32}$/;
const API_KEY = /^SK[0-9a-fA-F]{32}$/;
const SERVICE = /^MG[0-9a-fA-F]{32}$/;
const MESSAGE = /^(SM|MM)[0-9a-fA-F]{32}$/;
const PHONE = /^\+[1-9][0-9]{6,14}$/;
// Receipt validation only: the configured Messaging Service selects the sender.
// https://www.twilio.com/docs/numbers-and-senders/short-codes (3..7 digits)
// https://www.twilio.com/docs/messaging/guides/sending-international-sms-guide
const SHORT_CODE = /^[0-9]{3,7}$/;
const ALPHA_SENDER = /^(?=.*[A-Za-z])[A-Za-z0-9 .+&_-]{1,11}$/;
const smsSender = (value: unknown): value is string => typeof value === "string"
  && (PHONE.test(value) || SHORT_CODE.test(value) || ALPHA_SENDER.test(value));
const CLIENT_REF = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_RESPONSE_BYTES = 65536; // Local memory guard, not provider retention/policy.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LOST: SubmitOutcome = Object.freeze({ kind: "lost_response" });
const isText = (value: unknown): value is string => typeof value === "string";
const validSecret = (value: unknown): value is string => isText(value)
  && value.length > 0 && value.length <= 4096 && !/[\x00-\x20\x7f]/.test(value);
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function captureConfig(config: TwilioProviderConfig) {
  try {
    const { accountSid, timeoutMs, credentials, sender, statusCallbackUrl, submissionKey } = config;
    if (!isText(accountSid) || !ACCOUNT.test(accountSid) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000) throw null;
    let username: string, password: string;
    if (credentials.kind === "api-key") {
      username = credentials.apiKeySid; password = credentials.apiKeySecret;
      if (!isText(username) || !API_KEY.test(username) || !validSecret(password)) throw null;
    } else if (credentials.kind === "auth-token") {
      username = accountSid; password = credentials.authToken;
      if (!validSecret(password)) throw null;
    } else throw null;
    let from: string | null = null, service: string | null = null;
    if (sender.kind === "phone") {
      from = sender.from;
      if (!isText(from) || !PHONE.test(from)) throw null;
    } else if (sender.kind === "messaging-service") {
      service = sender.messagingServiceSid;
      if (!isText(service) || !SERVICE.test(service)) throw null;
    } else throw null;
    let callback: string | null = null;
    if (statusCallbackUrl !== undefined) {
      if (!isText(statusCallbackUrl) || statusCallbackUrl.length > 2048 || /\s/.test(statusCallbackUrl)) throw null;
      const url = new URL(statusCallbackUrl);
      if (url.protocol !== "https:" || !url.hostname || url.hostname.includes("_") || url.username || url.password || url.hash) throw null;
      // Preserve the configured spelling for the future signature verifier.
      callback = statusCallbackUrl;
    }
    let key: Readonly<{ keyId: string; bytes: Buffer }> | null = null;
    if (submissionKey !== undefined) {
      if (!CLIENT_REF.test(submissionKey.keyId) || !(submissionKey.secret instanceof Uint8Array) || submissionKey.secret.byteLength !== 32) throw null;
      key = Object.freeze({ keyId: submissionKey.keyId, bytes: Buffer.from(submissionKey.secret) });
    }
    return Object.freeze({ accountSid, timeoutMs, from, service, callback, key,
      url: `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`,
      authorization: `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}` });
  } catch {
    // Never propagate a URL parser/accessor/credential error containing secrets.
    throw new Error("Twilio provider configuration invalid");
  }
}

function captureMessage(message: ProviderSubmit): Readonly<ProviderSubmit> {
  try {
    const { clientRef, to, body } = message;
    if (!isText(clientRef) || !CLIENT_REF.test(clientRef) || !isText(to) || !PHONE.test(to)
      || !isText(body) || body.length === 0 || body.length > 1600 || LONE_SURROGATE.test(body)) throw null;
    return Object.freeze({ clientRef, to, body });
  } catch {
    throw new Error("Twilio submission input invalid");
  }
}

function captureWitness(value: unknown): ProviderSubmissionWitness | null {
  try {
    if (!record(value) || value.version !== "v1" || !isText(value.keyId) || !CLIENT_REF.test(value.keyId)
      || !isText(value.mac) || !/^[0-9a-f]{64}$/.test(value.mac)) return null;
    return Object.freeze({ version: "v1", keyId: value.keyId, mac: value.mac });
  } catch { return null; }
}

/** One text a member sent to a Seats sender, as Twilio's message list reports it. */
export interface TwilioInboundMessage {
  /** Lowercase-hex message SID: the form the stored reply function accepts. */
  readonly sid: string;
  readonly from: string;
  readonly body: string;
  readonly sentAt: Date;
}
/** R1: the Twilio adapter also reads the account's incoming texts (no webhook needed). */
export interface TwilioSmsProvider extends SmsProvider {
  /** Every incoming text sent at or after `since` (inclusive), oldest first. All or nothing: null
   * when any page could not be read in full or the page bound was reached, so a caller never
   * advances past texts it did not see. `unusable` counts incoming texts Seats cannot record
   * against (sender is not a phone number, or an id the stored function refuses); the caller
   * must make that visible. */
  listInbound(query: { since: Date }): Promise<{
    readonly messages: readonly TwilioInboundMessage[]; readonly unusable: number;
    /** The newest sent time on any listed text, incoming or sent, by Twilio's own clock; null when
     * the list was empty. A caller keeps its place with this, never with the local clock. */
    readonly newestSentAt: Date | null;
  } | null>;
}

const INBOUND_SID = /^(SM|MM)[0-9a-f]{32}$/;
const RFC2822_UTC = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), (0[1-9]|[12][0-9]|3[01]) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) [0-9]{4} ([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9] (\+0000|GMT)$/;
/** Twilio's largest page. The list also holds every text Seats sent, so a busy Sunday must not
 * be able to exhaust the bound: 20 pages is 20,000 messages in one pass. */
const LIST_PAGE_SIZE = 1000;
const LIST_MAX_PAGES = 20;
/** Local memory guard for one list page (a full page of long texts is about 3 MB). */
const LIST_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

export function createTwilioProvider(config: TwilioProviderConfig, transport?: TwilioHttpTransport): TwilioSmsProvider {
  const pinned = captureConfig(config);
  if (transport !== undefined && typeof transport !== "function") throw new Error("Twilio transport invalid");
  const send: TwilioHttpTransport = transport ?? globalThis.fetch.bind(globalThis);
  const now = performance.now.bind(performance);
  function witness(input: Pick<ProviderSubmit, "clientRef" | "to" | "body">): ProviderSubmissionWitness | null {
    if (!pinned.key) return null;
    const fields = [input.clientRef, pinned.accountSid, pinned.service !== null ? "messaging-service" : "phone",
      pinned.service ?? pinned.from!, input.to, input.body];
    const framed: Buffer[] = [Buffer.from("Seats/provider/submission/v1\0", "utf8")];
    for (const field of fields) {
      const bytes = Buffer.from(field, "utf8"), size = Buffer.alloc(4);
      size.writeUInt32BE(bytes.byteLength); framed.push(size, bytes);
    }
    return Object.freeze({ version: "v1", keyId: pinned.key.keyId,
      mac: createHmac("sha256", pinned.key.bytes).update(Buffer.concat(framed)).digest("hex") });
  }
  function matches(actual: ProviderSubmissionWitness | null, expected: ProviderSubmissionWitness): boolean {
    return actual !== null && actual.version === expected.version && actual.keyId === expected.keyId
      && timingSafeEqual(Buffer.from(actual.mac, "hex"), Buffer.from(expected.mac, "hex"));
  }
  interface Reply { status: number; value: Record<string, unknown> }
  async function request(method: "POST" | "GET", url: string, body?: string, maxBytes = MAX_RESPONSE_BYTES): Promise<Reply | null> {
      const controller = new AbortController();
      const endsAt = now() + pinned.timeoutMs;
      let expired = false;
      let cancelReader: (() => void) | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timely = () => !expired && !controller.signal.aborted && now() < endsAt;
      const deadline = new Promise<null>(resolve => {
        timer = setTimeout(() => { expired = true; controller.abort(); cancelReader?.(); resolve(null); }, pinned.timeoutMs);
      });
      const operation = (async (): Promise<Reply | null> => {
        // Exactly one invocation. Redirects fail instead of forwarding credentials.
        const headers: Record<string, string> = { Authorization: pinned.authorization, Accept: "application/json" };
        if (method === "POST") headers["Content-Type"] = "application/x-www-form-urlencoded";
        const response = await send(url, Object.freeze({ method, headers: Object.freeze(headers),
          ...(body !== undefined ? { body } : {}), signal: controller.signal, redirect: "error" as const,
          credentials: "omit" as const, cache: "no-store" as const, referrerPolicy: "no-referrer" as const }));
        if (!timely()) { void response.body?.cancel().catch(() => {}); return null; }
        const status = response.status;
        const mime = response.headers.get("content-type");
        const length = response.headers.get("content-length");
        if (!Number.isInteger(status) || !mime || !/^application\/json(?:\s*;|$)/i.test(mime)
          || (length !== null && (!/^[0-9]+$/.test(length) || Number(length) > maxBytes)) || !response.body) {
          void response.body?.cancel().catch(() => {}); return null;
        }
        const reader = response.body.getReader();
        cancelReader = () => { try { void reader.cancel().catch(() => {}); } catch { /* redacted cancellation failure */ } };
        const decoder = new TextDecoder("utf-8", { fatal: true });
        let bytes = 0, text = "";
        try {
          while (true) {
            const chunk = await reader.read();
            if (!timely()) return null;
            if (chunk.done) break;
            bytes += chunk.value.byteLength;
            if (bytes > maxBytes) { cancelReader(); return null; }
            text += decoder.decode(chunk.value, { stream: true });
          }
          text += decoder.decode();
        } finally {
          // A stalled custom transport cannot hold up the caller's deadline.
          cancelReader?.(); cancelReader = undefined;
          try { reader.releaseLock(); } catch { /* pending custom read; abort/cancel already requested */ }
        }
        if (!timely() || text.length === 0) return null;
        const value: unknown = JSON.parse(text);
        return timely() && record(value) ? { status, value } : null;
      })().catch((): null => null); // No raw transport/provider errors escape.
      try { return await Promise.race([operation, deadline]); }
      finally { if (timer !== undefined) clearTimeout(timer); controller.abort(); cancelReader?.(); }
  }
  function bindResource(value: Record<string, unknown>, input: Readonly<ProviderSubmit>, expectedSid?: string): ProviderResourceReceipt | null {
        if (!isText(value.sid) || !MESSAGE.test(value.sid) || (expectedSid !== undefined && value.sid !== expectedSid)
          || value.account_sid !== pinned.accountSid || value.to !== input.to || value.body !== input.body
          || value.direction !== "outbound-api") return null;
        if (pinned.service !== null) {
          if (value.messaging_service_sid !== pinned.service || !(value.from === null || smsSender(value.from))) return null;
        } else if (value.from !== pinned.from) return null;
        const accepted = value.status === "queued" || value.status === "sending" || value.status === "sent"
          || (pinned.service !== null && value.status === "accepted");
        let status: ProviderResourceStatus = value.status === "delivered" ? "delivered"
          : value.status === "failed" ? "failed" : value.status === "undelivered" ? "undelivered" : accepted ? "accepted" : "unknown";
        if ((status === "accepted" || status === "delivered") && value.error_code !== null && value.error_code !== undefined) status = "unknown";
        let providerTime: Date | null = null;
        if (isText(value.date_updated) && /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), (0[1-9]|[12][0-9]|3[01]) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) [0-9]{4} ([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9] (\+0000|GMT)$/.test(value.date_updated)) {
          const parsed = Date.parse(value.date_updated);
          if (Number.isFinite(parsed) && new Date(parsed).toUTCString() === value.date_updated.replace(/\+0000$/, "GMT")) providerTime = new Date(parsed);
        }
        return { sid: value.sid, status, providerTime };
  }
  return Object.freeze({
    prepareSubmission(message: ProviderSubmit): ProviderSubmissionWitness | null { return witness(captureMessage(message)); },
    async submit(message: ProviderSubmit): Promise<SubmitOutcome> {
      const input = captureMessage(message);
      let stored: ProviderSubmissionWitness | null;
      try { stored = captureWitness(message.witness); } catch { stored = null; }
      if (!stored || !matches(witness(input), stored)) throw new Error("Twilio submission witness unavailable");
      const form = new URLSearchParams({ To: input.to, Body: input.body });
      if (pinned.service !== null) form.set("MessagingServiceSid", pinned.service); else form.set("From", pinned.from!);
      if (pinned.callback !== null) form.set("StatusCallback", pinned.callback);
      // clientRef remains local correlation, never a provider idempotency field.
      const reply = await request("POST", pinned.url, form.toString());
      if (!reply) return LOST;
      const { status, value } = reply;
      if (status === 400 && value.status === 400 && !("sid" in value)) {
        if (value.code === 21610) return { kind: "rejected", reason: "opted_out" };
        if (value.code === 21211) return { kind: "rejected", reason: "invalid_number" };
      }
      // Documented definite no-create 4xx failures are distinct from opt-out and
      // number validity. Other statuses (including 5xx) remain uncertain.
      if ([400,401,403,404,405,422].includes(status) && value.status === status && !("sid" in value)
        && isText(value.message) && (value.code === undefined || (Number.isSafeInteger(value.code) && Number(value.code) >= 10000 && Number(value.code) <= 99999))) {
        return { kind: "rejected", reason: "provider_rejected", httpStatus: status,
          ...(typeof value.code === "number" ? { providerCode: value.code } : {}) };
      }
      if (status !== 201) return LOST;
      const receipt = bindResource(value, input);
      return receipt ? { kind: "created", ...receipt } : LOST;
    },
    async lookup(clientRef: string) {
      if (!isText(clientRef) || !CLIENT_REF.test(clientRef)) throw new Error("Twilio lookup input invalid");
      // No clientRef lookup/idempotency claim; null is not evidence of no-send.
      return null;
    },
    async fetchKnown(submission: KnownProviderSubmission): Promise<ProviderResourceReceipt | null> {
      let expectedSid: string, clientRef: string, stored: ProviderSubmissionWitness | null;
      try {
        expectedSid = submission.sid; clientRef = submission.clientRef; stored = captureWitness(submission.witness);
        if (!isText(expectedSid) || !MESSAGE.test(expectedSid) || !isText(clientRef) || !CLIENT_REF.test(clientRef)) throw null;
      }
      catch { throw new Error("Twilio known message input invalid"); }
      if (!stored || !pinned.key || stored.keyId !== pinned.key.keyId) return null;
      const url = `${pinned.url.slice(0, -5)}/${expectedSid}.json`;
      const reply = await request("GET", url);
      // 404/deletion/no response never establishes no-send or authorizes retry.
      if (reply?.status !== 200) return null;
      let input: Readonly<ProviderSubmit>;
      try { input = captureMessage({ clientRef, to: reply.value.to as string, body: reply.value.body as string }); }
      catch { return null; }
      if (!matches(witness(input), stored)) return null;
      return bindResource(reply.value, input, expectedSid);
    },
    async listInbound(query: { since: Date }) {
      const since = query?.since instanceof Date ? query.since.getTime() : NaN;
      if (!Number.isFinite(since)) throw new Error("Twilio list input invalid");
      // Twilio's DateSent filter is a whole UTC day; the exact bound is applied here. Twilio
      // returns the list newest first, so reading stops at the first page wholly older than
      // `since`. https://www.twilio.com/docs/messaging/api/message-resource#read-multiple-message-resources
      const listPath = pinned.url.slice("https://api.twilio.com".length);
      const first = new URLSearchParams({ "DateSent>": new Date(since).toISOString().slice(0, 10), PageSize: String(LIST_PAGE_SIZE) });
      // "DateSent>=YYYY-MM-DD": the ">" belongs to the parameter name (sent as DateSent%3E=...).
      let next: string | null = `${listPath}?${first.toString()}`;
      const found = new Map<string, TwilioInboundMessage>();
      const unusable = new Set<string>();
      let newest = -Infinity;
      for (let page = 0; next !== null; page++) {
        if (page >= LIST_MAX_PAGES) return null;
        const reply = await request("GET", `https://api.twilio.com${next}`, undefined, LIST_MAX_RESPONSE_BYTES);
        if (reply?.status !== 200 || !Array.isArray(reply.value.messages)) return null;
        let anyCurrent = false;
        for (const item of reply.value.messages as unknown[]) {
          if (!record(item) || !isText(item.sid) || !MESSAGE.test(item.sid) || item.account_sid !== pinned.accountSid
            || !isText(item.direction)) return null;
          // An unsent row (queued, failed before sending) has no sent time; it is never incoming.
          const sent = isText(item.date_sent) && RFC2822_UTC.test(item.date_sent) ? Date.parse(item.date_sent) : NaN;
          if (Number.isFinite(sent) && sent > newest) newest = sent;
          if (item.direction !== "inbound") {
            if (!Number.isFinite(sent) || sent >= since) anyCurrent = true;
            continue;
          }
          if (!Number.isFinite(sent) || !isText(item.from) || !isText(item.body)) return null;
          if (sent < since) continue;
          anyCurrent = true;
          // Not a member's phone (short code, alphanumeric) or an id the stored function would
          // refuse (Twilio issues lowercase ids): nothing Seats can record against. Counted, so
          // the caller reports it; never silently dropped.
          if (!PHONE.test(item.from) || !INBOUND_SID.test(item.sid) || item.body.length > 4096) { unusable.add(item.sid); continue; }
          found.set(item.sid, Object.freeze({ sid: item.sid, from: item.from, body: item.body, sentAt: new Date(sent) }));
        }
        const uri: unknown = reply.value.next_page_uri;
        if (uri === null || uri === undefined || !anyCurrent) next = null;
        // Only a further page of this same account's list is followed, never another host or path.
        else if (isText(uri) && uri.length <= 2048 && uri.startsWith(`${listPath}?`) && !/[\s#\\]/.test(uri)) next = uri;
        else return null;
      }
      const messages = Object.freeze([...found.values()].sort((a, b) => a.sentAt.getTime() - b.sentAt.getTime() || (a.sid < b.sid ? -1 : 1)));
      return Object.freeze({ messages, unusable: unusable.size, newestSentAt: Number.isFinite(newest) ? new Date(newest) : null });
    },
  });
}
