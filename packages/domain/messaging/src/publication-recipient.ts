/** Real canonical recipient port for a stored publication; no recipient directory or DTO grant. */
import type { Clock } from "@seats/shared";
import { requireMessagingPurpose, readCurrentMessagingRecipient } from "../../consent/src/current-worker-recipient.ts";
import type { PublicationOriginSqlDependencies } from "./publication-origin-sql.ts";

export function createPublicationRecipientReader(clock: Clock): PublicationOriginSqlDependencies["currentRecipient"] {
  return async (tx, authorized, scope) => {
    const { lease, origin } = scope;
    if (authorized.tenantId !== origin.tenantId || lease.tenantId !== origin.tenantId
      || lease.jobId !== origin.sourceOutboxId || lease.occurrenceId !== origin.occurrenceId) return null;
    const grant = await requireMessagingPurpose(tx, {
      leaseId: lease.leaseId, leaseToken: lease.leaseToken, holderId: lease.holderId, tenantId: origin.tenantId,
      occurrenceId: origin.occurrenceId, purpose: "messaging.dispatch", personId: origin.recipientPersonId,
      expectedRevocationRevision: lease.revision, sourceOutboxId: origin.sourceOutboxId,
    });
    if (!grant || grant.recipientAudience !== scope.recipientAudience) return null;
    return readCurrentMessagingRecipient(tx, grant, {
      personId: origin.recipientPersonId, aboutPersonIds: scope.aboutPersonIds,
    }, clock);
  };
}
