/** RD-4 local/test host root for publication notices: the binding the normal worker entry
 * passes to startWorker so it subscribes to messaging.dispatch and delivers to the local sink.
 *
 * MOCK DELIVERY ONLY. The reviewed v3 decision verifier does not exist; the fingerprints and
 * proof sent to the finalizer below are fixed labels that nothing authenticates. SQL accepts
 * them only in a database carrying the local/test admission marker (migrations 0061/0062);
 * everywhere else the finalizer still stops with SQLSTATE 55000 before writing.
 * Production is refused here, in loadWorkerConfig (SINK_URL) and again in startWorker. */
import { createHash, randomUUID } from "node:crypto";
import http from "node:http";
import pg from "pg";
import { startLocalEventReminderRelease } from "../jobs/local-event-reminders.ts";
import { recordProviderOptOut, startSendersAfterOptOutSync } from "../jobs/optout-sync.ts";
import { startDeliveryStatusRefresh } from "../jobs/delivery-status-refresh.ts";
import { withTransaction } from "@seats/db";
import { loadWorkerConfig } from "@seats/shared";
import { renderPublicationMessage } from "../../../../packages/domain/messaging/src/publication-render.ts";
import type { LocalPublicationBinding } from "../jobs/local-publication.ts";
import { publicationWorkerTimestampMicros } from "./publication-worker-rpc.ts";
import { createPublicationSourceScopeResolver } from "./publication-source-scope.ts";
import { createLocalHttpProvider } from "../../../../packages/sms/src/local-http-provider.ts";
import { realDestinationsAllowed, selectSmsProvider } from "../../../../packages/sms/src/twilio-from-config.ts";
import { REAL_US_PHONE } from "../../../../packages/shared/src/config.ts";
import type { SmsProvider } from "../../../../packages/domain/messaging/src/support.ts";
import { isQuiet, nextQuietOpening, quietHolds, type QuietClass } from "../../../../packages/sms/src/quiet.ts";

type Row = Record<string, unknown>;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PROVIDER_MESSAGE_SID = /^(SM|MM)[0-9a-fA-F]{32}$/;
/** Fictional numbers only: NANP 555 area code, or the reserved 555-01xx line range. */
export const SYNTHETIC_DESTINATION = /^\+1(?:555\d{7}|[2-9]\d{2}55501\d{2})$/;
export const LOCAL_PUBLICATION_HOLDER = "seats-local-worker";
export const DEFAULT_LOOPBACK_PORT = 20990;
const label = (name: string) => createHash("sha256").update(`Seats/local-mock/unverified/${name}`).digest("hex");
/** Not evidence of anything. Shape-valid placeholders for the unbound v3 verifier inputs. */
export const LOCAL_UNVERIFIED_FINGERPRINTS = Object.freeze({
  origin: label("origin"), recipient: label("recipient"), proof: label("proof"), safety: label("safety"),
});

function isLoopbackSink(url: URL): boolean {
  return url.hostname === "127.0.0.1" && /^\d+$/.test(url.port) && Number(url.port) >= 20000 && Number(url.port) <= 29999;
}

/** The local HTTP provider only talks to http://127.0.0.1:20000-29999. Inside a compose stack
 * the sink is another container (http://sink:3202), so the worker relays its own loopback port
 * to it. Only a single-label host on the stack network (no dot, so never an internet name) or
 * 127.0.0.1 is accepted as the relay target, and only GET/POST /messages is relayed. */
export async function loopbackSinkUrl(sinkUrl: string, port: number): Promise<{ url: string; close(): Promise<void> }> {
  const target = new URL(sinkUrl);
  if (target.protocol !== "http:" || target.username || target.password || target.search || target.hash
    || target.pathname !== "/" || !/^(?:127\.0\.0\.1|[a-z][a-z0-9-]{0,62})$/.test(target.hostname)) {
    throw new Error("Local publication sink must be a stack-local http origin");
  }
  if (isLoopbackSink(target)) return { url: target.origin, async close() {} };
  if (!Number.isInteger(port) || port < 20000 || port > 29999) throw new Error("Local publication loopback port unavailable");
  const endpoint = new URL("/messages", target).href;
  const server = http.createServer((request, response) => {
    const reply = (status: number, body: string) => {
      response.writeHead(status, { "content-type": "application/json", connection: "close" });
      response.end(body);
    };
    if (request.url !== "/messages" || (request.method !== "GET" && request.method !== "POST")) return reply(404, '{"error":"not_found"}');
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 64 * 1024) request.destroy(); else chunks.push(chunk);
    });
    request.on("end", () => {
      const post = request.method === "POST";
      void fetch(endpoint, { method: post ? "POST" : "GET", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(10_000),
        ...(post ? { headers: { "content-type": "application/json" }, body: Buffer.concat(chunks) } : {}) })
        .then(async upstream => reply(upstream.status, await upstream.text()))
        .catch(() => { response.destroy(); }); // An unknown upstream outcome must not look like an answer.
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  server.unref();
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise(resolve => server.close(() => resolve())) };
}

export interface LocalPublicationBindingOptions {
  readonly pool: pg.Pool;
  readonly witnessKey: Uint8Array;
  readonly witnessKeyId: string;
  readonly publicBaseUrl: string | null;
  readonly timeoutMs?: number;
  readonly sinkUrl?: string;
  /** A configured real provider (SMS_PROVIDER=twilio). Absent: the local sink, as before. */
  readonly provider?: SmsProvider;
  /** P8: true only with a real provider AND the real-phone policy (realDestinationsAllowed).
   * Then real-format US numbers are sendable as well as fictional 555 ones. Default false. */
  readonly realDestinations?: boolean;
  readonly log?: (event: Record<string, unknown>) => void;
}

export function createLocalPublicationBinding(options: LocalPublicationBindingOptions): LocalPublicationBinding {
  const { pool } = options;
  const log = options.log ?? (() => undefined);
  return {
    transport: { timeoutMs: options.timeoutMs ?? 5000, witnessKeyId: options.witnessKeyId, witnessKey: options.witnessKey },
    holderId: LOCAL_PUBLICATION_HOLDER,
    ...(options.sinkUrl ? { sinkUrl: options.sinkUrl } : {}),
    ...(options.provider ? { provider: options.provider } : {}),
    async finalizePrepared(rpc, lease, attemptId) {
      const origin = await rpc.readOrigin(lease);
      if (!origin || typeof origin !== "object") return null;
      const notice = (origin as { notice?: { purpose?: unknown } }).notice;
      const purpose = notice?.purpose;
      if (purpose !== "assignment" && purpose !== "changed_assignment") return null;
      // The finalizer's prior-clock floor must be this transaction's latest database
      // observation; a fresh lease check is that observation.
      const current = await rpc.require(lease);
      if (!current) return null;
      return rpc.finalizeCurrent(current, {
        attemptId, noticePurpose: purpose,
        originFingerprint: LOCAL_UNVERIFIED_FINGERPRINTS.origin,
        recipientFingerprint: LOCAL_UNVERIFIED_FINGERPRINTS.recipient,
        proof: LOCAL_UNVERIFIED_FINGERPRINTS.proof,
        currentSafetyFingerprint: LOCAL_UNVERIFIED_FINGERPRINTS.safety,
        expiresMicros: publicationWorkerTimestampMicros(current.validUntil).toString(),
        priorObservedMicros: publicationWorkerTimestampMicros(current.databaseNow).toString(),
      });
    },
    async dispatchCommitted(source, provider) {
      const attemptId = randomUUID();
      // One transaction: claim the single attempt, render, and store the request witness.
      // Anything thrown here rolls the claim back, so nothing unsent is left claimed.
      const claimed = await withTransaction(pool, async tx => {
        await tx.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
        // RD-4b quiet hours. A pending notice that comes due in the ward's quiet hours is held
        // with a stored release time (0063); the release loop below sends it at that time.
        // A notice already held is not re-evaluated: its stored time decides, in the claim.
        const schedule = await tx.query<Row>(`SELECT notice_timezone,notice_class,notice_state,database_now
          FROM public.seats_read_local_notice_schedule($1::uuid)`, [source.sourceOutboxId]);
        const due = schedule[0];
        if (schedule.length === 1 && due && due.notice_state === "pending" && typeof due.notice_timezone === "string"
          && typeof due.notice_class === "string" && due.database_now instanceof Date
          && quietHolds(due.notice_class as QuietClass, isQuiet(due.database_now, due.notice_timezone))) {
          const until = nextQuietOpening(due.database_now, due.notice_timezone).toISOString();
          const held = await tx.query<Row>("SELECT public.seats_hold_local_notice_quiet($1::uuid,$2::timestamptz) AS held",
            [source.sourceOutboxId, until]);
          if (held.length !== 1 || held[0]?.held !== true) throw new Error("Local notice quiet hold was not stored");
          return { heldUntil: until };
        }
        const rows = await tx.query<Row>(`SELECT notice_tenant_id::text,notice_recipient_id::text,notice_audience,
          notice_destination,notice_template,notice_template_version,notice_locale,notice_params
          FROM public.seats_claim_local_notice_dispatch($1::uuid,$2::uuid)`, [source.sourceOutboxId, attemptId]);
        if (rows.length === 0) return null; // Stopped texts, ended membership, held revision or already attempted.
        const row = rows[0];
        if (rows.length !== 1 || !row || row.notice_tenant_id !== source.tenantId
          || row.notice_recipient_id !== source.recipientPersonId) throw new Error("Local notice claim does not match its source");
        const to = row.notice_destination, template = row.notice_template, version = row.notice_template_version;
        const locale = row.notice_locale, params = row.notice_params;
        const body = ((): string | null => {
          if (typeof template !== "string" || typeof version !== "number" || (locale !== "en" && locale !== "es" && locale !== "pt-BR")
            || !params || typeof params !== "object" || Array.isArray(params)) return null;
          try {
            const rendered = renderPublicationMessage(template, locale, params as Record<string, string | number>,
              options.publicBaseUrl ?? undefined, version);
            return rendered && typeof rendered.text === "string" && rendered.text ? rendered.text : null;
          } catch {
            return null;
          }
        })();
        const destinationOk = typeof to === "string"
          && (SYNTHETIC_DESTINATION.test(to) || (options.realDestinations === true && options.provider !== undefined && REAL_US_PHONE.test(to)));
        if (!destinationOk || !body) {
          // Never sendable as stored: end it now (0065) instead of failing the job, which would retry for ever.
          const ended = await tx.query<Row>("SELECT public.seats_end_unsendable_local_notice($1::uuid,$2::uuid) AS ended",
            [source.sourceOutboxId, attemptId]);
          if (ended.length !== 1 || ended[0]?.ended !== true) throw new Error("Unsendable local notice was not ended");
          return { unsendable: destinationOk ? "content" : "destination" };
        }
        const message = { clientRef: attemptId, to: to as string, body };
        const witness = provider.prepareSubmission?.(message);
        if (!witness) throw new Error("Local notice witness unavailable");
        const stored = await tx.query<Row>(`SELECT public.seats_witness_local_notice_dispatch($1::uuid,$2::uuid,$3::text,$4::text) AS stored`,
          [source.sourceOutboxId, attemptId, witness.keyId, witness.mac]);
        if (stored.length !== 1 || stored[0]?.stored !== true) throw new Error("Local notice witness was not stored");
        return { ...message, witness, audience: row.notice_audience };
      });
      if (!claimed) {
        log({ event: "publication-notice-withheld", outbox_id: source.sourceOutboxId });
        return;
      }
      if ("unsendable" in claimed) {
        log({ event: "publication-notice-ended", outbox_id: source.sourceOutboxId, reason: claimed.unsendable, state: "expired_undelivered" });
        return;
      }
      if ("heldUntil" in claimed) {
        log({ event: "publication-notice-held", outbox_id: source.sourceOutboxId, reason: "quiet_hours", until: claimed.heldUntil });
        return;
      }
      // The attempt and its witness are committed. Exactly one bounded submission follows.
      const outcome = await provider.submit({ clientRef: claimed.clientRef, to: claimed.to, body: claimed.body, witness: claimed.witness });
      // The sink acknowledges with a uuid; a real provider returns its own message SID (0077).
      // A receipt the provider already reports as failed is not an acceptance (as in the reminder path).
      const providerSid = outcome.kind === "created" && outcome.status !== "failed" && outcome.status !== "undelivered"
        && PROVIDER_MESSAGE_SID.test(outcome.sid) ? outcome.sid : null;
      const sid = providerSid ?? (outcome.kind === "accepted" && uuid.test(outcome.sid) ? outcome.sid : null);
      // R1: Twilio refused the number as opted out (21610). Record the STOP, with the same stored
      // effect as an incoming STOP, so the member shows as "texts off". The notice outcome below is
      // unchanged: nothing was sent and nothing is resubmitted.
      if (outcome.kind === "rejected" && outcome.reason === "opted_out") {
        const stopped = await recordProviderOptOut(pool, claimed.to).catch(() => null);
        log({ event: "publication-notice-optout", outbox_id: source.sourceOutboxId,
          recorded: stopped === null ? "error" : stopped ? "stopped" : "already_stopped" });
      }
      const recorded = await withTransaction(pool, async tx => {
        await tx.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
        const rows = providerSid
          ? await tx.query<Row>(`SELECT public.seats_record_local_notice_provider_outcome($1::uuid,$2::uuid,$3::text) AS recorded`,
            [source.sourceOutboxId, attemptId, providerSid])
          : await tx.query<Row>(`SELECT public.seats_record_local_notice_outcome($1::uuid,$2::uuid,$3::uuid) AS recorded`,
            [source.sourceOutboxId, attemptId, sid]);
        return rows.length === 1 && rows[0]?.recorded === true;
      });
      log({ event: "publication-notice-dispatch", outbox_id: source.sourceOutboxId, audience: claimed.audience,
        delivery: options.provider ? "twilio" : "mock",
        outcome: sid ? "accepted" : outcome.kind === "rejected" ? "rejected" : "unknown", recorded });
      // Never resubmit: the one-attempt index keeps an unknown outcome for reconciliation.
      if (!sid || !recorded) throw new Error("Local notice outcome unknown; retained for reconciliation");
    },
  };
}

/** Releases held notices at their stored time. The time lives in message_intent.due_at, so a
 * restarted worker picks up where the stopped one left off. Each due source goes through the
 * same resolve and claim as a first dispatch; the claim sends at most once and re-reads consent,
 * so a STOP recorded during the hold ends the notice instead of sending it. */
export function startLocalNoticeRelease(pool: pg.Pool, binding: LocalPublicationBinding, options: {
  readonly environment: "local" | "test"; readonly sinkUrl: string; readonly intervalMs?: number;
  readonly log?: (event: Record<string, unknown>) => void;
}): { stop(): void } {
  const resolve = createPublicationSourceScopeResolver(pool);
  const provider = binding.provider ?? createLocalHttpProvider({ ...binding.transport, environment: options.environment, sinkUrl: options.sinkUrl });
  const log = options.log ?? (() => undefined);
  let running = false;
  const tick = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      const due = await withTransaction(pool, async tx => {
        await tx.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
        return tx.query<Row>("SELECT due_source::text FROM public.seats_due_local_notices(20)");
      });
      for (const row of due) {
        try {
          try {
            const source = typeof row.due_source === "string" ? await resolve(row.due_source) : null;
            if (source) await binding.dispatchCommitted(source, provider);
          } catch (error) {
            // A throw is not a refusal: a notice the catalogue cannot render is ended inside the
            // claim (0065) without throwing. What throws here is transient (database, sink), so the
            // row stays due and is tried again on the next tick, not closed.
            log({ event: "publication-notice-release-error", outbox_id: row.due_source, error: String(error) });
            continue;
          }
          // Whatever the claim definitely refused at its stored time (membership ended, source no
          // longer current) is closed, so it is never sent later and never scanned again.
          const closed = await withTransaction(pool, async tx => {
            await tx.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
            return tx.query<Row>("SELECT public.seats_close_due_local_notice($1::uuid) AS closed", [row.due_source]);
          });
          if (closed[0]?.closed === true) log({ event: "publication-notice-hold-closed", outbox_id: row.due_source });
        } catch (error) {
          log({ event: "publication-notice-release-error", outbox_id: row.due_source, error: String(error) });
        }
      }
    } catch (error) {
      log({ event: "publication-notice-release-error", error: String(error) });
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void tick(), options.intervalMs ?? 2000);
  timer.unref();
  return { stop() { clearInterval(timer); } };
}

/** Normal-entry wiring. Returns undefined (no messaging.dispatch subscription, the previous
 * behaviour) unless LOCAL_PUBLICATION_WITNESS_KEY is set. Refuses production outright. */
export async function localPublicationBindingFromEnv(env: NodeJS.ProcessEnv): Promise<LocalPublicationBinding | undefined> {
  // Read first, so SMS_PROVIDER=twilio with a missing or malformed value stops the worker at
  // startup. Unset or "sink" changes nothing below.
  const sms = selectSmsProvider(env);
  const log = (event: Record<string, unknown>) => { process.stdout.write(`${JSON.stringify({ service: "worker", ...event })}\n`); };
  if (sms.kind === "twilio") {
    const config = loadWorkerConfig(env);
    if (config.environment === "production") throw new Error("Local publication delivery is refused in production");
    // The worker entry still posts its foundation marker to the sink; ride texts do not use it.
    if (!config.sinkUrl) throw new Error("Local publication delivery requires SINK_URL");
    const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 2 });
    const realDestinations = realDestinationsAllowed(env);
    const binding = createLocalPublicationBinding({ pool, witnessKey: sms.witnessKey, witnessKeyId: sms.witnessKeyId,
      publicBaseUrl: config.publicBaseUrl, provider: sms.provider, realDestinations, log });
    // R1: read the STOPs Twilio received while this machine was off BEFORE anything can send.
    // The release loops below and the messaging.dispatch subscription (startWorker, after this
    // function returns) are the only senders, and none exists until this pass has finished.
    const { environment, sinkUrl } = config;
    await startSendersAfterOptOutSync(pool, sms.provider, () => {
      startLocalNoticeRelease(pool, binding, { environment, sinkUrl, log });
      startLocalEventReminderRelease(pool, sms.provider, { log, realDestinations });
    }, { log });
    startDeliveryStatusRefresh(pool, sms.provider, { log });
    return binding;
  }
  const key = env.LOCAL_PUBLICATION_WITNESS_KEY;
  if (key === undefined || key === "") return undefined;
  const config = loadWorkerConfig(env);
  if (config.environment === "production") throw new Error("Local publication delivery is refused in production");
  if (!config.sinkUrl) throw new Error("Local publication delivery requires SINK_URL");
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error("LOCAL_PUBLICATION_WITNESS_KEY must be 64 lowercase hex characters");
  const port = env.LOCAL_PUBLICATION_LOOPBACK_PORT === undefined ? DEFAULT_LOOPBACK_PORT : Number(env.LOCAL_PUBLICATION_LOOPBACK_PORT);
  const sink = await loopbackSinkUrl(config.sinkUrl, port);
  const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 2 });
  const binding = createLocalPublicationBinding({
    pool, witnessKey: Buffer.from(key, "hex"), witnessKeyId: "local-fixture-v1", publicBaseUrl: config.publicBaseUrl, sinkUrl: sink.url, log,
  });
  startLocalNoticeRelease(pool, binding, { environment: config.environment, sinkUrl: sink.url, log });
  const reminderProvider = createLocalHttpProvider({
    ...binding.transport, environment: config.environment, sinkUrl: sink.url,
  });
  startLocalEventReminderRelease(pool, reminderProvider, { log });
  return binding;
}
