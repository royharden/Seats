import { randomUUID } from "node:crypto";
import { withTransaction } from "@seats/db";
import { createPublicationWorkerRpc, type PublicationWorkerRpcLease, type PublicationEnqueueResult } from "../bootstrap/publication-worker-rpc.ts";
import type { Pool } from "pg";
import { createPublicationSourceScopeResolver, type PublicationWorkerSourceScope } from "../bootstrap/publication-source-scope.ts";
import { createLocalHttpProvider, type LocalHttpProviderOptions } from "../../../../packages/sms/src/local-http-provider.ts";
import type { SmsProvider } from "../../../../packages/domain/messaging/src/support.ts";

/** The host root owns the scoped SQL role, current-recipient checks, durable transitions
 * and reconciliation. Queue payloads cannot supply a binding or a provider destination. */
export interface LocalPublicationBinding {
  transport: Pick<LocalHttpProviderOptions, "timeoutMs" | "witnessKeyId" | "witnessKey">;
  holderId: string;
  /** Loopback origin for the local provider when SINK_URL is another stack container. */
  sinkUrl?: string;
  /** Set only when SMS_PROVIDER selects a real provider; absent means the local sink. */
  provider?: SmsProvider;
  finalizePrepared(rpc: ReturnType<typeof createPublicationWorkerRpc>, lease: PublicationWorkerRpcLease,
    attemptId: string): Promise<PublicationEnqueueResult | null>;
  dispatchCommitted(source: PublicationWorkerSourceScope, provider: SmsProvider): Promise<void>;
}

type ReceiptObservation = { outcome: "unresolved" } | { outcome: "confirmed_enqueue"; intentId: string };

export class PublicationReconciliationRequired extends Error {
  readonly receipt: ReceiptObservation;
  constructor(receipt: ReceiptObservation, options?: ErrorOptions) {
    super("Publication preparation requires reconciliation", options);
    this.receipt = receipt;
  }
}

async function observeOriginalReceipt(pool: Pool, sourceId: string, originalAttemptId: string): Promise<ReceiptObservation> {
  return withTransaction(pool, async tx => {
    await tx.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
    const grants = await tx.query<{ admitted: boolean }>(
      "SELECT session_user='seats_worker' AND current_user='seats_worker' AND " +
      "coalesce(has_function_privilege(current_user,to_regprocedure(" +
      "'public.seats_read_reserved_enqueue_receipt(uuid,uuid)'),'EXECUTE'),false) AS admitted");
    if (grants.length !== 1 || grants[0]?.admitted !== true) return { outcome: "unresolved" };
    const rows = await tx.query<{confirmed_intent_id: string}>(
      "SELECT confirmed_intent_id::text FROM public.seats_read_reserved_enqueue_receipt($1::uuid,$2::uuid)",
      [sourceId,originalAttemptId]);
    const id = rows[0]?.confirmed_intent_id;
    if (rows.length !== 1 || typeof id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
      return { outcome: "unresolved" };
    }
    return { outcome: "confirmed_enqueue", intentId: id };
  });
}

export function createLocalPublicationConsumer(
  pool: Pool, environment: "local" | "test", sinkUrl: string, binding: LocalPublicationBinding,
) {
  const resolve = createPublicationSourceScopeResolver(pool);
  const provider = binding.provider ?? createLocalHttpProvider({ ...binding.transport, environment, sinkUrl });
  return async (sourceOutboxId: string): Promise<void> => {
    const source = await resolve(sourceOutboxId);
    if (!source) throw new Error("Stored publication source unavailable");
    const { holderId } = binding;
    const attemptId = randomUUID();
    const prepared = await withTransaction(pool, tx => createPublicationWorkerRpc(tx).prepare({
      sourceOutboxId: source.sourceOutboxId, holderId, attemptId,
    }));
    if (!prepared || prepared.tenantId !== source.tenantId) {
      throw new Error("Publication preparation requires reconciliation");
    }
    if (prepared.outcome === "reconcile_required") {
      let observation: ReceiptObservation;
      try {
        observation = await observeOriginalReceipt(pool, source.sourceOutboxId, prepared.attemptId);
      } catch (cause) {
        throw new PublicationReconciliationRequired({outcome:"unresolved"}, {cause});
      }
      // Even a confirmed local enqueue cannot acknowledge or restart dispatch.
      throw new PublicationReconciliationRequired(observation);
    }
    if (prepared.outcome === "withheld") return;
    let intentState = prepared.intentState;
    if (prepared.outcome === "prepared") {
      const result = await withTransaction(pool, async tx => {
        const rpc = createPublicationWorkerRpc(tx);
        const issued = await rpc.claim({ tenantId: source.tenantId, sourceOutboxId: source.sourceOutboxId, holderId });
        if (!issued || issued.recipientPersonId !== source.recipientPersonId) throw new Error("Publication lease unavailable");
        const lease = await rpc.require(issued);
        if (!lease) throw new Error("Publication lease unavailable");
        const final = await binding.finalizePrepared(rpc, lease, attemptId);
        if (!final || (final.outcome !== "withheld" && (final.outcome !== "enqueued" || !final.intentId))) {
          throw new Error("Publication finalization unavailable");
        }
        return final;
      });
      if (result.outcome === "withheld") return;
      intentState = result.intentState;
    } else if (prepared.outcome !== "observed_enqueued") {
      throw new Error("Publication preparation unavailable");
    }
    if (intentState === "provider_accepted" || intentState === "delivered") return;
    if (intentState !== "pending" && intentState !== "held_quiet") {
      throw new Error("Observed publication requires reconciliation");
    }
    // The native dispatcher must claim only a currently due, unsent business intent.
    // An observed enqueue is not evidence that an earlier submission failed.
    await binding.dispatchCommitted(source, provider);
  };
}
