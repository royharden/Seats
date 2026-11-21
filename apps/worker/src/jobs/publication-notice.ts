/** A canonical messaging.dispatch publication job produces a durable message intent.
 * Provider submission remains the existing outbound dispatcher, after commit. */
import { setTransactionContext, withTransaction, type Tx } from "@seats/db";
import type { AuthorizedContext, Clock } from "@seats/shared";
import type { Pool } from "pg";
import { claimWorkerLease, type WorkerAuthoritySynchronization } from "../../../../packages/domain/messaging/src/worker-lease.ts";
import { createSqlPublicationOriginSource, type PublicationOriginSqlDependencies } from "../../../../packages/domain/messaging/src/publication-origin-sql.ts";
import { enqueuePublicationNotice } from "../../../../packages/domain/messaging/src/publication-notice.ts";

export interface PublicationNoticeRuntime {
  publicBaseUrl?: string;
  pool: Pool; authorized: AuthorizedContext; clock: Clock; holderId: string;
  synchronize: WorkerAuthoritySynchronization;
  currentRecipient: PublicationOriginSqlDependencies["currentRecipient"];
  contactToken: PublicationOriginSqlDependencies["contactToken"];
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
export class PublicationNoticeUnavailable extends Error {
  constructor() { super("Current publication notice unavailable; retain for reconciliation."); }
}

/** Same-Tx helper exported for focused protocol tests. Only actual SQL lease/origin can enqueue. */
export async function consumePublicationNotice(tx: Tx, runtime: Omit<PublicationNoticeRuntime, "pool">, sourceOutboxId: string) {
  const auth = Object.freeze({ ...runtime.authorized, capabilities: Object.freeze([...runtime.authorized.capabilities]) });
  if (!uuid.test(sourceOutboxId) || !uuid.test(auth.tenantId) || !runtime.holderId) throw new PublicationNoticeUnavailable();
  // Canonical authority mutex BEFORE source/lease row locks.
  await runtime.synchronize(tx);
  const rows = await tx.query<{ intent: string; payload: unknown }>(
    "SELECT intent,payload FROM domain_outbox WHERE tenant_id=$1::uuid AND outbox_id=$2::uuid FOR SHARE",
    [auth.tenantId, sourceOutboxId]);
  const row = rows[0];
  if (rows.length !== 1 || row?.intent !== "messaging.dispatch" || !object(row.payload)) throw new PublicationNoticeUnavailable();
  const payload = structuredClone(row.payload);
  if (payload.eventType !== "dispatch.publication_notice" || payload.messagingPurpose !== "messaging.dispatch"
    || payload.outboxId !== sourceOutboxId || payload.tenantId !== auth.tenantId
    || typeof payload.occurrenceId !== "string" || !uuid.test(payload.occurrenceId)
    || typeof payload.recipientPersonId !== "string" || !uuid.test(payload.recipientPersonId)
    || !Array.isArray(payload.permittedPersonIds) || payload.permittedPersonIds.length !== 1
    || payload.permittedPersonIds[0] !== payload.recipientPersonId) throw new PublicationNoticeUnavailable();
  const lease = await claimWorkerLease(tx, { tenantId: auth.tenantId, jobId: sourceOutboxId,
    occurrenceId: payload.occurrenceId, purpose: "messaging.dispatch", holderId: runtime.holderId,
    permittedPersonIds: [payload.recipientPersonId] }, runtime.synchronize);
  // Never acknowledge a busy lease as a consumed job. The queue retains/retries it.
  if (!lease) throw new PublicationNoticeUnavailable();
  const origins = createSqlPublicationOriginSource({ lease, synchronize: runtime.synchronize,
    currentRecipient: runtime.currentRecipient, contactToken: runtime.contactToken, publicBaseUrl: runtime.publicBaseUrl });
  const origin = await origins.lockCurrent(tx, auth, sourceOutboxId);
  if (!origin) throw new PublicationNoticeUnavailable();
  // No default urgency for a changed assignment. Producer must store its actual diff class.
  const changeClass = payload.changeClass === "changed_pickup" || payload.changeClass === "other_plan_change" ? payload.changeClass : undefined;
  if (origin.purpose === "changed_assignment" && !changeClass) throw new PublicationNoticeUnavailable();
  // enqueuePublicationNotice validates origin AGAIN immediately before idempotent insert.
  // Neither queue payload nor the first current-read result substitutes for that proof.
  const result = await enqueuePublicationNotice(tx, auth, origin, runtime.clock, origins, changeClass, runtime.publicBaseUrl);
  // Internal same-worker handoff only: the closure retains the actual private lease.
  // No raw lease/token is returned, persisted in a receipt, or exposed by HTTP.
  return { ...result, dispatchScope: Object.freeze({ sourceOutboxId, origins }) };
}

export function createPublicationNoticeJob(runtime: PublicationNoticeRuntime) {
  return (sourceOutboxId: string) => withTransaction(runtime.pool, async tx => {
    await tx.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
    await setTransactionContext(tx, runtime.authorized);
    return consumePublicationNotice(tx, runtime, sourceOutboxId);
  });
}
