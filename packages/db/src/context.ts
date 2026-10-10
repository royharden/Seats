import type { AuthorizedContext } from "@seats/shared";
import type { Tx } from "./tx.ts";

export async function setTransactionContext(tx: Tx, authorized: AuthorizedContext): Promise<void> {
  await tx.query("SELECT seats_set_context($1::uuid, $2::uuid, $3::text)", [
    authorized.tenantId,
    authorized.actorId,
    authorized.capabilities.join(","),
  ]);
}

export async function readContext(tx: Tx): Promise<{ tenantId: string; actorId: string }> {
  const rows = await tx.query<{ tenant_id: string | null; actor_id: string | null }>(
    `SELECT NULLIF(current_setting('seats.tenant_id', true), '') AS tenant_id,
            NULLIF(current_setting('seats.actor_id', true), '') AS actor_id`,
  );
  const row = rows[0];
  return { tenantId: row?.tenant_id ?? "", actorId: row?.actor_id ?? "" };
}
