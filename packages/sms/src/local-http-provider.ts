/** Local synthetic transport only. This adapter supplies no lease, recipient or
 * send permission. The fixed native worker must commit its guarded attempt and
 * stored request witness before invoking submit. No carrier is contacted. */
import { createHmac, timingSafeEqual } from "node:crypto";
import { hrtime } from "node:process";
import { setTimeout, clearTimeout } from "node:timers";
import type { KnownProviderSubmission, ProviderSubmit, ProviderSubmissionWitness,
  SmsProvider, SubmitOutcome } from "../../domain/messaging/src/support.ts";

export interface LocalHttpProviderOptions {
  readonly environment: "local" | "test";
  readonly sinkUrl: string;
  readonly timeoutMs: number;
  readonly witnessKeyId: string;
  readonly witnessKey: Uint8Array;
}

/** Transport-only custody. Opening a window supplies no business permission.
 * null means no POST was invoked; any invoked-but-uncertain POST is lost_response.
 * A window is one-shot even after rejection, expiry or an ambiguous response. */
export interface LocalHttpSubmitWindow {
  submit(message: ProviderSubmit): Promise<SubmitOutcome | null>;
  close(): void;
}
export interface LocalHttpProvider extends SmsProvider {
  openSubmitWindow(): LocalHttpSubmitWindow;
}
const monotonicNow = hrtime.bigint;

export function createLocalHttpProvider(options: LocalHttpProviderOptions): LocalHttpProvider {
  const url = new URL(options.sinkUrl);
  if (!["local", "test"].includes(options.environment) || url.protocol !== "http:"
    || url.hostname !== "127.0.0.1" || !/^\d+$/.test(url.port)
    || Number(url.port) < 20000 || Number(url.port) > 29999
    || url.username || url.password || url.pathname !== "/" || url.search || url.hash
    || !Number.isInteger(options.timeoutMs) || options.timeoutMs < 1 || options.timeoutMs > 30000
    || !/^[A-Za-z0-9-]{1,100}$/.test(options.witnessKeyId) || options.witnessKey.byteLength !== 32)
    throw new Error("Local synthetic provider configuration unavailable");
  const endpoint = new URL("/messages", url).href, timeout = options.timeoutMs;
  const keyId = options.witnessKeyId, secret = Buffer.from(options.witnessKey);
  const request = globalThis.fetch;
  function capture(message: ProviderSubmit): ProviderSubmit {
    if (!message || typeof message.clientRef !== "string" || !uuid.test(message.clientRef)
      || typeof message.to !== "string" || !/^\+[1-9]\d{6,14}$/.test(message.to)
      || typeof message.body !== "string" || !message.body || Buffer.byteLength(message.body, "utf8") > 16000)
      throw new Error("Local synthetic request unavailable");
    return Object.freeze({ clientRef: message.clientRef, to: message.to, body: message.body });
  }
  function witness(message: ProviderSubmit): ProviderSubmissionWitness {
    return Object.freeze({ version: "v1", keyId,
      mac: createHmac("sha256", secret).update(JSON.stringify(["Seats/local-sink/v1", endpoint,
        message.clientRef, message.to, message.body])).digest("hex") });
  }
  function matches(a: ProviderSubmissionWitness, b: unknown): boolean {
    if (!b || typeof b !== "object") return false;
    const v = b as Record<string, unknown>;
    return v.version === "v1" && v.keyId === a.keyId && typeof v.mac === "string"
      && /^[0-9a-f]{64}$/.test(v.mac) && timingSafeEqual(Buffer.from(a.mac, "hex"), Buffer.from(v.mac, "hex"));
  }
  async function saved(clientRef: string) {
    if (!uuid.test(clientRef)) return null;
    try {
      const response = await request(endpoint, { method: "GET", redirect: "error", cache: "no-store",
        signal: AbortSignal.timeout(timeout) });
      if (!response.ok) return null;
      const value: unknown = await response.json();
      if (!value || typeof value !== "object" || (value as { delivery?: unknown }).delivery !== "mock") return null;
      const messages = (value as { messages?: unknown }).messages;
      if (!Array.isArray(messages)) return null;
      const found: { sid: string; stored: ProviderSubmissionWitness }[] = [];
      for (const entry of messages) {
        if (!entry || entry.delivery !== "mock" || typeof entry.id !== "string" || !uuid.test(entry.id)
          || !entry.message || entry.message.channel !== "sms" || entry.message.clientRef !== clientRef) continue;
        const message = capture(entry.message);
        const expected = witness(message);
        if (!matches(expected, entry.message.witness)) return null;
        found.push({ sid: entry.id, stored: expected });
      }
      // Duplicate observations require reconciliation, never choose one SID.
      return found.length === 1 ? found[0]! : null;
    } catch { return null; }
  }
  function openSubmitWindow(): LocalHttpSubmitWindow {
    // Absolute native deadline and cancellation both start NOW, before an owner
    // awaits its final barrier. Neither a caller timestamp nor a later submit
    // can renew it. The monotonic check also covers a stalled event-loop timer.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    timer.unref();
    const deadline = monotonicNow() + BigInt(timeout) * 1_000_000n;
    let used = false, closed = false;
    const close = () => { closed = true; clearTimeout(timer); controller.abort(); };
    return Object.freeze({
      async submit(message: ProviderSubmit): Promise<SubmitOutcome | null> {
        if (used || closed) return null;
        used = true; // Never retry an ambiguous request through this window.
        try {
          const copy = capture(message), expected = witness(copy);
          if (!matches(expected, message.witness)) throw new Error("Committed local request witness required");
          const body = JSON.stringify({ ...copy, channel: "sms", delivery: "mock", witness: expected });
          if (controller.signal.aborted || monotonicNow() >= deadline) return null;
          try {
            const response = await request(endpoint, { method: "POST", redirect: "error",
              signal: controller.signal, headers: { "content-type": "application/json" }, body });
            if (response.status !== 201) return { kind: "lost_response" };
            const value: unknown = await response.json();
            // An acknowledgement arriving after custody elapsed cannot become
            // positive evidence, even if its event-loop timer ran late.
            if (controller.signal.aborted || monotonicNow() >= deadline) return { kind: "lost_response" };
            if (!value || typeof value !== "object") return { kind: "lost_response" };
            const ack = value as Record<string, unknown>;
            return ack.delivery === "mock" && typeof ack.id === "string" && uuid.test(ack.id)
              ? { kind: "accepted", sid: ack.id } : { kind: "lost_response" };
          } catch { return { kind: "lost_response" }; }
        } finally { close(); }
      },
      close,
    });
  }
  return Object.freeze({
    prepareSubmission(message: ProviderSubmit) { return witness(capture(message)); },
    openSubmitWindow,
    async submit(message: ProviderSubmit): Promise<SubmitOutcome> {
      // Existing callers retain the ordinary bounded submission ABI. Native
      // compositions open custody before their await and use that same window.
      return await openSubmitWindow().submit(message) ?? { kind: "lost_response" };
    },
    async lookup(clientRef: string) {
      const value = await saved(clientRef);
      return value ? { sid: value.sid, status: "accepted" as const } : null;
    },
    async fetchKnown(submission: KnownProviderSubmission) {
      const value = await saved(submission.clientRef);
      return value && value.sid === submission.sid && matches(value.stored, submission.witness)
        ? { sid: value.sid, status: "accepted" as const, providerTime: null } : null;
    },
  });
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
