import type { Tx } from "@seats/db";
import { readOwnStoredRequestStatus, type StoredRequestDependencies } from "./stored-request-status.ts";

/** `openRequestIds` are the ones that still ask for a ride: at least one required leg not cancelled.
 * A request the rider withdrew stays in `requestIds` but no longer stands in the way of a new one. */
type OwnRequestIndex = { kind: "ready"; requestIds: string[]; openRequestIds: string[] } | { kind: "neutral" | "unavailable" };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Rediscover only the current requester's records for this occurrence. Every
 * record passes the existing current-subject status reader before its ID leaves
 * the server. An unreadable candidate cannot become a fabricated empty index. */
export async function readOwnRequestIndex(tx: Tx, occurrenceId: string, deps: StoredRequestDependencies): Promise<OwnRequestIndex> {
  if (!uuid.test(occurrenceId)) return { kind: "neutral" };
  try {
    const principal = await deps.currentPrincipal(tx);
    if (!principal || !uuid.test(principal.tenantId) || !uuid.test(principal.actorId) || !principal.revision.trim()) return { kind: "neutral" };
    const rows = await tx.query<{ request_id: string }>(
      `SELECT r.request_id::text FROM ride_request r
       WHERE r.tenant_id=$1::uuid AND r.occurrence_id=$2::uuid AND r.requested_by=$3::uuid
         AND r.tenant_id=NULLIF(current_setting('seats.tenant_id',true),'')::uuid
         AND r.requested_by=NULLIF(current_setting('seats.actor_id',true),'')::uuid
       ORDER BY r.request_id`, [principal.tenantId, occurrenceId, principal.actorId]);
    if (rows.some(row => !uuid.test(row.request_id)) || new Set(rows.map(row => row.request_id)).size !== rows.length) return { kind: "unavailable" };
    const requestIds: string[] = [], openRequestIds: string[] = [];
    for (const row of rows) {
      const status = await readOwnStoredRequestStatus(tx, row.request_id, deps);
      if (status.kind !== "ready") return status;
      if (status.view.occurrence.occurrenceId !== occurrenceId) return { kind: "unavailable" };
      requestIds.push(row.request_id);
      if (status.view.legs.some(leg => leg.intent === "required" && leg.state !== "cancelled")) openRequestIds.push(row.request_id);
    }
    const after = await deps.currentPrincipal(tx);
    if (!after || after.tenantId !== principal.tenantId || after.actorId !== principal.actorId || after.revision !== principal.revision) return { kind: "neutral" };
    return { kind: "ready", requestIds, openRequestIds };
  } catch { return { kind: "unavailable" }; }
}
