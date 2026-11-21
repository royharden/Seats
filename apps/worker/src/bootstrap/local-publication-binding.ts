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
import { withTransaction } from "@seats/db";
import { loadWorkerConfig } from "@seats/shared";
import { renderPublicationMessage } from "../../../../packages/domain/messaging/src/publication-render.ts";
import type { LocalPublicationBinding } from "../jobs/local-publication.ts";
import { publicationWorkerTimestampMicros } from "./publication-worker-rpc.ts";

type Row = Record<string, unknown>;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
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
  readonly log?: (event: Record<string, unknown>) => void;
}

export function createLocalPublicationBinding(options: LocalPublicationBindingOptions): LocalPublicationBinding {
  const { pool } = options;
  const log = options.log ?? (() => undefined);
  return {
    transport: { timeoutMs: options.timeoutMs ?? 5000, witnessKeyId: options.witnessKeyId, witnessKey: options.witnessKey },
    holderId: LOCAL_PUBLICATION_HOLDER,
    ...(options.sinkUrl ? { sinkUrl: options.sinkUrl } : {}),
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
        const rows = await tx.query<Row>(`SELECT notice_tenant_id::text,notice_recipient_id::text,notice_audience,
          notice_destination,notice_template,notice_template_version,notice_locale,notice_params
          FROM public.seats_claim_local_notice_dispatch($1::uuid,$2::uuid)`, [source.sourceOutboxId, attemptId]);
        if (rows.length === 0) return null; // Stopped texts, ended membership, held revision or already attempted.
        const row = rows[0];
        if (rows.length !== 1 || !row || row.notice_tenant_id !== source.tenantId
          || row.notice_recipient_id !== source.recipientPersonId) throw new Error("Local notice claim does not match its source");
        const to = row.notice_destination, template = row.notice_template, version = row.notice_template_version;
        const locale = row.notice_locale, params = row.notice_params;
        if (typeof to !== "string" || !SYNTHETIC_DESTINATION.test(to)) throw new Error("Local notice destination is not a synthetic number");
        if (typeof template !== "string" || typeof version !== "number" || (locale !== "en" && locale !== "es" && locale !== "pt-BR")
          || !params || typeof params !== "object" || Array.isArray(params)) throw new Error("Local notice content unavailable");
        const rendered = renderPublicationMessage(template, locale, params as Record<string, string | number>,
          options.publicBaseUrl ?? undefined, version);
        if (!rendered || typeof rendered.text !== "string" || !rendered.text) throw new Error("Local notice content unavailable");
        const message = { clientRef: attemptId, to, body: rendered.text };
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
      // The attempt and its witness are committed. Exactly one bounded submission follows.
      const outcome = await provider.submit({ clientRef: claimed.clientRef, to: claimed.to, body: claimed.body, witness: claimed.witness });
      const sid = outcome.kind === "accepted" && uuid.test(outcome.sid) ? outcome.sid : null;
      const recorded = await withTransaction(pool, async tx => {
        await tx.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
        const rows = await tx.query<Row>(`SELECT public.seats_record_local_notice_outcome($1::uuid,$2::uuid,$3::uuid) AS recorded`,
          [source.sourceOutboxId, attemptId, sid]);
        return rows.length === 1 && rows[0]?.recorded === true;
      });
      log({ event: "publication-notice-dispatch", outbox_id: source.sourceOutboxId, audience: claimed.audience,
        delivery: "mock", outcome: sid ? "accepted" : "unknown", recorded });
      // Never resubmit: the one-attempt index keeps an unknown outcome for reconciliation.
      if (!sid || !recorded) throw new Error("Local notice outcome unknown; retained for reconciliation");
    },
  };
}

/** Normal-entry wiring. Returns undefined (no messaging.dispatch subscription, the previous
 * behaviour) unless LOCAL_PUBLICATION_WITNESS_KEY is set. Refuses production outright. */
export async function localPublicationBindingFromEnv(env: NodeJS.ProcessEnv): Promise<LocalPublicationBinding | undefined> {
  const key = env.LOCAL_PUBLICATION_WITNESS_KEY;
  if (key === undefined || key === "") return undefined;
  const config = loadWorkerConfig(env);
  if (config.environment === "production") throw new Error("Local publication delivery is refused in production");
  if (!config.sinkUrl) throw new Error("Local publication delivery requires SINK_URL");
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error("LOCAL_PUBLICATION_WITNESS_KEY must be 64 lowercase hex characters");
  const port = env.LOCAL_PUBLICATION_LOOPBACK_PORT === undefined ? DEFAULT_LOOPBACK_PORT : Number(env.LOCAL_PUBLICATION_LOOPBACK_PORT);
  const sink = await loopbackSinkUrl(config.sinkUrl, port);
  const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 2 });
  return createLocalPublicationBinding({
    pool, witnessKey: Buffer.from(key, "hex"), witnessKeyId: "local-fixture-v1", publicBaseUrl: config.publicBaseUrl, sinkUrl: sink.url,
    log: event => { process.stdout.write(`${JSON.stringify({ service: "worker", ...event })}\n`); },
  });
}
