import type { AuthorizedContext } from "@seats/shared";
import type { Tx } from "./tx.ts";

// Domain authorization, independent of the session library: an authenticated identity acts in a
// tenant only through an unrevoked person link and a membership in that tenant. Anything else is
// null (forbidden). The requested tenant is a question, never an answer.
export async function authorizeActor(
  tx: Tx,
  authUserId: string,
  requestedTenantId: string,
): Promise<AuthorizedContext | null> {
  const rows = await tx.query<{ person_id: string; tenant_id: string; capabilities: string[] }>(
    `SELECT l.person_id::text, m.tenant_id::text, m.capabilities
     FROM person_auth_link l
     JOIN membership m ON m.person_id = l.person_id AND m.tenant_id = $2::uuid
     WHERE l.auth_user_id = $1::uuid AND l.revoked_at IS NULL`,
    [authUserId, requestedTenantId],
  );
  const row = rows[0];
  if (!row) {
    return null;
  }
  return { actorId: row.person_id, tenantId: row.tenant_id, capabilities: row.capabilities };
}
