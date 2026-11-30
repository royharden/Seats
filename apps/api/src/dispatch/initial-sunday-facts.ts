import type { CurrentPlanningFacts } from "../../../../packages/domain/dispatch/src/planning-sql.ts";
import type { PublicationControl, PublicationTx } from "../../../../packages/domain/dispatch/src/publication-sql.ts";
import type { SundayKey } from "../../../../packages/domain/dispatch/src/sunday-publication.ts";
import type { HeldSupplySqlDependencies } from "../../../../packages/domain/supply/src/matching-held-publication-sql.ts";
import { databaseTimestampMicros } from "../../../../packages/shared/src/database-clock.ts";

// The first publication has no previously notified pairing only if the current
// occurrence has never had a plan. Cancellation or a superseded plan is history.
export const initialSundayNotified: CurrentPlanningFacts["notified"] = async (tx, scope) => {
  const rows = await tx.query(`SELECT o.occurrence_id::text FROM occurrence o
    WHERE o.tenant_id=$1::uuid AND o.occurrence_id=$2::uuid AND o.input_version=$3
      AND o.kind IN ('sunday','one_off') AND o.status='scheduled' AND o.publication_revision=0
      AND NOT EXISTS (SELECT 1 FROM dispatch_plan p
        WHERE p.tenant_id=o.tenant_id AND p.occurrence_id=o.occurrence_id)`,
    [scope.tenantId, scope.occurrenceId, scope.inputVersion]);
  return rows.length === 1 && rows[0]?.occurrence_id === scope.occurrenceId ? [] : null;
};

export function createInitialSundayDisposition(
  controls: (tx: PublicationTx, scope: SundayKey) => Promise<PublicationControl | null>,
): HeldSupplySqlDependencies["disposition"] {
  return async (grant, offer, tx) => {
    const control = await controls(tx, grant.scope);
    const now = databaseTimestampMicros(grant.databaseNow);
    const received = databaseTimestampMicros(offer.answered_at);
    const cutoff = databaseTimestampMicros(control?.publishBefore);
    if (!control?.planningAllowed || control.mode !== (grant.eventPreviewDigest ? "leader_event" : "weekly_automatic") || now === null
      || received === null || cutoff === null || received > now || offer.occurrence_id !== grant.scope.occurrenceId
      || offer.sunday !== grant.sunday || offer.status !== "confirmed") return "phase_unresolved";
    if ((received < cutoff) !== (offer.phase === "before_cutoff")) return "phase_unresolved";
    if (received >= cutoff || now >= cutoff) return "outside_automatic";
    return "automatic";
  };
}
