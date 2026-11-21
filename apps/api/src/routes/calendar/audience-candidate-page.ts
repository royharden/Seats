import { MAX_CANDIDATE_IDS_PER_RESOLUTION } from "../../dispatch/event-audience-selection.ts";
import type { Tx } from "@seats/db";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function candidateCursor(query: unknown): string | null | undefined {
  if (!query || typeof query !== "object" || Array.isArray(query)) return undefined;
  const keys = Object.keys(query);
  if (keys.length === 0) return null;
  if (keys.length !== 1 || keys[0] !== "after") return undefined;
  const after = (query as { after?: unknown }).after;
  return typeof after === "string" && uuid.test(after) ? after.toLowerCase() : undefined;
}

export async function readCandidatePage(tx: Tx, tenantId: string, after: string | null) {
  const limit = MAX_CANDIDATE_IDS_PER_RESOLUTION;
  const rows = await tx.query<{ person_id: string }>(
    `SELECT p.person_id::text FROM people_profile p
     JOIN membership m ON m.tenant_id=p.tenant_id AND m.person_id=p.person_id
     WHERE p.tenant_id=$1::uuid AND p.account_state='claimed' AND 'member'=ANY(m.capabilities)
       AND ($2::uuid IS NULL OR p.person_id > $2::uuid)
     ORDER BY p.person_id LIMIT $3`, [tenantId, after, limit + 1]);
  const personIds = rows.slice(0, limit).map(row => row.person_id);
  return { personIds, nextAfter: rows.length > limit ? personIds[limit - 1]! : null };
}
