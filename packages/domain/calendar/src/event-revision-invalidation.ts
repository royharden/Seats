import type { EventStoragePorts } from "./one-off-event-store.ts";

/** The occurrence update and its AFTER trigger precede this check on the same Tx.
 * Throwing here rolls back the edit, audience, notice holds, history and receipt. */
export const invalidateEventRevision: EventStoragePorts["invalidate"] = async (tx, actor, event) => {
  if (!Number.isSafeInteger(event.previousRevision) || event.previousRevision < 1 ||
      event.revision !== event.previousRevision + 1 || !Number.isSafeInteger(event.revision) ||
      !Number.isSafeInteger(event.inputVersion) || event.inputVersion < 1 ||
      (event.action !== "revise" && event.action !== "cancel")) {
    throw new Error("Invalid event revision transition");
  }
  const rows = await tx.query<{ installed: boolean }>(
    `SELECT true AS installed FROM public.event_revision_fence f
     JOIN public.occurrence o USING (tenant_id,occurrence_id)
     WHERE f.tenant_id=$1::uuid AND f.occurrence_id=$2::uuid AND f.previous_revision=$3
       AND f.revision=$4 AND f.input_version=$5 AND f.status=$6 AND f.actor_id=$7::uuid
       AND o.kind='one_off' AND o.revision=f.revision AND o.input_version=f.input_version
       AND o.status=f.status AND f.tenant_id=NULLIF(current_setting('seats.tenant_id',true),'')::uuid
       AND f.actor_id=NULLIF(current_setting('seats.actor_id',true),'')::uuid`,
    [actor.tenantId,event.occurrenceId,event.previousRevision,event.revision,event.inputVersion,
      event.action === "cancel" ? "cancelled" : "scheduled",actor.actorId]);
  if (rows.length !== 1 || rows[0]?.installed !== true) throw new Error("Event revision invalidation unavailable");
};
