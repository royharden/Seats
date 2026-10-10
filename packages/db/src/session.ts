import { createHash } from "node:crypto";
import type { AuthorizedContext, Clock } from "@seats/shared";
import type { Tx } from "./tx.ts";

export function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export async function authenticateSession(tx: Tx, token: string, clock: Clock): Promise<AuthorizedContext | null> {
  const rows = await tx.query<{ person_id: string; tenant_id: string; capabilities: string[] }>(
    `SELECT s.person_id::text, s.tenant_id::text, m.capabilities
     FROM auth_session s
     JOIN membership m ON m.tenant_id = s.tenant_id AND m.person_id = s.person_id
     WHERE s.token_hash = $1 AND s.expires_at > $2::timestamptz`,
    [tokenHash(token), clock.now().toISOString()],
  );
  const row = rows[0];
  if (!row) {
    return null;
  }
  return { actorId: row.person_id, tenantId: row.tenant_id, capabilities: row.capabilities };
}
