import type { AuthorizedContext } from "@seats/shared";
import type { Tx } from "./tx.ts";

// Domain authorization, independent of the session library: an authenticated identity acts in a
// tenant only through an unrevoked person link and a membership in that tenant. Anything else is
// null (forbidden). The requested tenant is a question, never an answer. The lookup runs through
// seats_authorize (migration 0003), because the app role can read neither person_auth_link nor
// another ward's membership.
export async function authorizeActor(
  tx: Tx,
  authUserId: string,
  requestedTenantId: string,
): Promise<AuthorizedContext | null> {
  const rows = await tx.query<{ person_id: string; tenant_id: string; capabilities: string[] }>(
    "SELECT person_id::text, tenant_id::text, capabilities FROM seats_authorize($1::uuid, $2::uuid)",
    [authUserId, requestedTenantId],
  );
  const row = rows[0];
  if (!row) {
    return null;
  }
  return { actorId: row.person_id, tenantId: row.tenant_id, capabilities: row.capabilities };
}
