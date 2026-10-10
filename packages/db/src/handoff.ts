import type { Clock } from "@seats/shared";
import type { Tx } from "./tx.ts";

export async function handoffOutbox(tx: Tx, tenantId: string, outboxId: string, clock: Clock): Promise<number> {
  const rows = await tx.query<{ outbox_id: string }>(
    `UPDATE domain_outbox
     SET handed_off_at = $3::timestamptz
     WHERE tenant_id = $1::uuid AND outbox_id = $2::uuid AND handed_off_at IS NULL
     RETURNING outbox_id::text`,
    [tenantId, outboxId, clock.now().toISOString()],
  );
  return rows.length;
}
