/** Internal transport boundary. Server bootstrap owns configuration/transport;
 * this module creates no account/session, public proof route or retry loop. */
export interface TwilioVerifyHTTPReply {
  readonly status: number;
  readonly url: string;
  readonly redirected: boolean;
  readonly body: ReadableStream<Uint8Array> | null;
}
export interface TwilioVerifyHTTPOptions {
  readonly accountSid: string;
  readonly serviceSid: string;
  readonly credential: Readonly<{ kind: "api-key"; apiKeySid: string; secret: string }
    | { kind: "account-token"; authToken: string }>;
  readonly codeLength: number;
  readonly requestTimeoutMs: number;
  /** Required bounded transport; no global fetch/default/network is selected. */
  readonly transport: (url: string, init: Readonly<RequestInit>) => Promise<TwilioVerifyHTTPReply>;
}
export type TwilioStartResult = Readonly<{ kind: "sent"; verificationSid: string }
  | { kind: "failed" | "uncertain" }>;
export type TwilioCheckResult = Readonly<{ kind: "approved" | "invalid" | "uncertain" }>;
const SID = { AC: /^AC[0-9a-fA-F]{32}$/, VA: /^VA[0-9a-fA-F]{32}$/, VE: /^VE[0-9a-fA-F]{32}$/, SK: /^SK[0-9a-fA-F]{32}$/ };
const PHONE = /^\+[1-9][0-9]{7,14}$/;
const canonicalSid = (value: unknown, kind: keyof typeof SID): string | null =>
  typeof value === "string" && SID[kind].test(value) ? kind + value.slice(2).toLowerCase() : null;
const unavailable = () => new Error("Verification provider configuration unavailable.");

export function createTwilioVerifyHTTP(options: TwilioVerifyHTTPOptions) {
  const accountSid = canonicalSid(options?.accountSid, "AC"), serviceSid = canonicalSid(options?.serviceSid, "VA");
  const credential = options?.credential, codeLength = options?.codeLength, timeout = options?.requestTimeoutMs;
  if (!accountSid || !serviceSid || !credential || typeof options.transport !== "function"
    || !Number.isSafeInteger(codeLength) || codeLength < 4 || codeLength > 10
    || !Number.isSafeInteger(timeout) || timeout < 1 || timeout > 30_000) throw unavailable();
  let username: string, secret: string;
  if (credential.kind === "api-key") {
    const key = canonicalSid(credential.apiKeySid, "SK");
    if (!key || typeof credential.secret !== "string" || !/^[A-Za-z0-9]{32,128}$/.test(credential.secret)) throw unavailable();
    username = key; secret = credential.secret;
  } else if (credential.kind === "account-token") {
    if (typeof credential.authToken !== "string" || !/^[0-9a-fA-F]{32}$/.test(credential.authToken)) throw unavailable();
    username = accountSid; secret = credential.authToken;
  } else throw unavailable();
  const authorization = "Basic " + Buffer.from(username + ":" + secret).toString("base64");
  const transport = options.transport, base = "https://verify.twilio.com/v2/Services/" + serviceSid;
  async function request(endpoint: "Verifications" | "VerificationCheck", fields: Readonly<Record<string, string>>) {
    const url = base + "/" + endpoint, controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined, reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const work = (async () => {
        const reply = await transport(url, Object.freeze({ method: "POST", redirect: "error", credentials: "omit",
          cache: "no-store", referrerPolicy: "no-referrer", signal: controller.signal,
          headers: Object.freeze({ authorization, "content-type": "application/x-www-form-urlencoded", accept: "application/json" }),
          body: new URLSearchParams(fields).toString() }));
        const status = reply.status, body = reply.body;
        if (controller.signal.aborted) { if (body) void body.cancel().catch(() => {}); throw Error(); }
        if (reply.redirected || reply.url !== url || !Number.isInteger(status)) throw Error();
        // Never emit raw provider text, keys, phones, codes or mutable response objects.
        if (endpoint === "Verifications" && status >= 400 && status < 500) return { status, data: null };
        if (!([200, 201].includes(status)) || !body) throw Error();
        reader = body.getReader();
        const chunks: Uint8Array[] = []; let bytes = 0;
        for (;;) {
          const next = await reader.read(); if (next.done) break;
          if (!(next.value instanceof Uint8Array) || (bytes += next.value.byteLength) > 16_384) throw Error();
          chunks.push(next.value.slice());
        }
        const data: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        return { status, data };
      })();
      return await Promise.race([work, new Promise<never>((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(Error()); }, timeout);
      })]);
    } catch { return null; }
    finally {
      clearTimeout(timer); controller.abort();
      // Cancellation must not strand timeout cleanup on a hostile/failed reader.
      if (reader) {
        const owned = reader;
        try { void owned.cancel().then(() => { try { owned.releaseLock(); } catch {} }, () => {}); } catch {}
      }
    }
  }
  function identity(value: unknown, phone: string) {
    if (!value || typeof value !== "object") return null;
    const v = value as Record<string, unknown>;
    const id = canonicalSid(v.sid, "VE");
    return id && canonicalSid(v.account_sid, "AC") === accountSid && canonicalSid(v.service_sid, "VA") === serviceSid
      && v.to === phone && v.channel === "sms" && typeof v.status === "string" ? { id, status: v.status } : null;
  }
  return Object.freeze({
    async start(phone: string): Promise<TwilioStartResult> {
      if (typeof phone !== "string" || !PHONE.test(phone)) return { kind: "failed" };
      const reply = await request("Verifications", { To: phone, Channel: "sms" });
      if (!reply) return { kind: "uncertain" };
      if (reply.status >= 400 && reply.status < 500) return { kind: "failed" };
      const value = identity(reply.data, phone);
      return reply.status === 201 && value?.status === "pending"
        ? Object.freeze({ kind: "sent", verificationSid: value.id }) : { kind: "uncertain" };
    },
    async check(phone: string, verificationSid: string, code: string): Promise<TwilioCheckResult> {
      const id = canonicalSid(verificationSid, "VE");
      if (typeof phone !== "string" || !PHONE.test(phone) || !id || typeof code !== "string"
        || !new RegExp("^[0-9]{" + codeLength + "}$").test(code)) return { kind: "invalid" };
      // Always check the durable exact VerificationSid, never a phone-only lookup.
      const reply = await request("VerificationCheck", { VerificationSid: id, Code: code });
      const value = reply ? identity(reply.data, phone) : null;
      if (!value || value.id !== id) return { kind: "uncertain" };
      if (value.status === "approved") return { kind: "approved" };
      return ["pending", "canceled", "max_attempts_reached", "deleted", "failed", "expired"].includes(value.status)
        ? { kind: "invalid" } : { kind: "uncertain" };
    },
  });
}
