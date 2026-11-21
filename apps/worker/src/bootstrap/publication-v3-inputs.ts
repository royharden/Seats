import { canonicalDigest } from "../../../../packages/shared/src/digest.ts";
import { databaseTimestampMicros } from "../../../../packages/shared/src/database-clock.ts";
import { createSelectedPublicationWorkerOrigin, type SelectedPublicationWorkerOrigin } from "./publication-worker-origin.ts";
import { createPublicationWorkerRecipient, type PublicationWorkerCurrentRecipient } from "./publication-worker-recipient.ts";
import type { createPublicationWorkerRpc, PublicationWorkerRpcLease, PublicationCurrentDecisionContext } from "./publication-worker-rpc.ts";
import { PUBLICATION_V3_ALGORITHM, PUBLICATION_V3_DECISION, publicationAuthenticatedCurrentDecisionFrame } from "./publication-current-decision-v3.ts";

type Rpc = ReturnType<typeof createPublicationWorkerRpc>;
interface CurrentAssignmentEvidence {
  readonly attemptId: string;
  readonly lease: PublicationWorkerRpcLease;
  readonly origin: SelectedPublicationWorkerOrigin;
  readonly recipient: PublicationWorkerCurrentRecipient;
  readonly relationships: unknown;
  readonly safety: unknown;
  readonly context: PublicationCurrentDecisionContext;
}

/** Private bootstrap port, bound to the original transaction and its locked
 * inputs. Implementations must qualify the selected route, current contact and
 * suppression, all subjects, journal and physical target/key context. Return
 * the binding digest only for that independently checked evidence. No key bytes
 * or queue-supplied authority enter this collector. No implementation installed. */
export interface QualifiedPublicationV3Authority {
  readonly rpc: Rpc;
  readonly targetId: string;
  readonly keyId: string;
  inspect(evidence: CurrentAssignmentEvidence): Promise<Readonly<{
    evidenceDigest: string;
    originFingerprint: string;
    recipientFingerprint: string;
    currentSafetyFingerprint: string;
    validUntilMicros: string;
  }> | null>;
}

const fingerprint = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

/** First assignments only. Returns unsigned verifier input bytes, never a proof,
 * a recipient DTO, an enqueue decision or an instruction to dispatch. */
export function createPublicationV3InputReader(rpc: Rpc, authority: QualifiedPublicationV3Authority | null, publicBaseUrl?: string) {
  const readOrigin = createSelectedPublicationWorkerOrigin(rpc, publicBaseUrl ? {publicBaseUrl} : {});
  const readRecipient = createPublicationWorkerRecipient(rpc);
  const inspect = authority?.rpc === rpc ? authority.inspect.bind(authority) : null;
  const targetId = authority?.targetId, keyId = authority?.keyId;
  return async (issued: PublicationWorkerRpcLease, attemptId: string): Promise<Buffer | null> => {
    if (!inspect) return null;
    const lease = await rpc.require(issued);
    if (!lease) return null;
    const locator = await rpc.resolveCurrentSource(lease.sourceOutboxId);
    if (!locator || locator.tenantId !== lease.tenantId || locator.sourceOutboxId !== lease.sourceOutboxId
      || locator.occurrenceId !== lease.occurrenceId) return null;
    const origin = await readOrigin(lease);
    if (!origin || origin.origin.purpose !== "assignment" || !origin.selectedRouteIds.length) return null;
    const recipient = await readRecipient(lease, origin.expectedRecipient);
    if (!recipient) return null;
    const relationships = await rpc.readRelationships(lease);
    if (!relationships) return null;
    const safety = await rpc.readCurrentSafety(relationships.lease);
    if (!safety) return null;
    const context = await rpc.currentDecisionContext(safety.lease,attemptId);
    if (!context || context.targetId !== targetId || context.keyId !== keyId
      || context.algorithmVersion !== PUBLICATION_V3_ALGORITHM || context.decision !== PUBLICATION_V3_DECISION) return null;
    const evidence = Object.freeze({attemptId, lease, origin, recipient, relationships:relationships.graph, safety:safety.safety, context});
    // Correlate the qualified observation with this entire batch, including route IDs,
    // subject list, consenting contact, revision pins and physical Tx identity.
    // This correlation digest is distinct from the three protocol fingerprints.
    const expected = canonicalDigest(evidence);
    const checked = await inspect(evidence);
    if (!checked) return null;
    const {evidenceDigest,originFingerprint,recipientFingerprint,currentSafetyFingerprint,validUntilMicros} = checked;
    if (evidenceDigest !== expected || ![originFingerprint,recipientFingerprint,currentSafetyFingerprint].every(fingerprint)
      || typeof validUntilMicros !== "string" || !/^[1-9][0-9]{0,24}$/.test(validUntilMicros)) return null;
    const expires = BigInt(context.expiresMicros);
    const noticeEnd = origin.origin.expiresAt === null ? expires : databaseTimestampMicros(origin.origin.expiresAt);
    if (noticeEnd === null || expires > noticeEnd || expires > BigInt(validUntilMicros)) return null;
    // Recheck after the awaited authority/journal boundary; use only the native
    // original Tx's clock history. A copied lease or poisoned history cannot pass.
    const finalLease = await rpc.require(safety.lease);
    const floor = finalLease && databaseTimestampMicros(finalLease.databaseNow);
    if (floor === null || floor < BigInt(context.databaseNowMicros) || floor >= expires) return null;
    return publicationAuthenticatedCurrentDecisionFrame([
      context.keyVersion,context.keyId,context.targetId,context.databaseOid,context.serverStartedMicros,
      context.backendPid,context.transactionId,lease.tenantId,lease.sourceOutboxId,lease.leaseId,lease.revision,
      attemptId,originFingerprint,recipientFingerprint,context.algorithmVersion,context.decision,context.expiresMicros,
      context.leaseTokenBinding,origin.origin.purpose,currentSafetyFingerprint,floor.toString(),
    ]);
  };
}
