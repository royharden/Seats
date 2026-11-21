/** Private source selection only. This metadata is NOT a lease, member purpose,
 * current-recipient decision, qualified route or permission to send. The mounted
 * composition must retain its actual pool; queue input supplies one source UUID.
 */
import type { Pool } from "pg";
import { withTransaction } from "@seats/db";

export interface PublicationWorkerSourceScope {
  readonly tenantId: string;
  readonly sourceOutboxId: string;
  readonly recipientPersonId: string;
}

const uuid = (v: unknown): v is string => typeof v === "string"
  && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);

export class PublicationSourceScopeUnavailable extends Error {
  constructor() { super("Current publication source scope unavailable."); }
}

/** The real SQL boundary verifies exact worker LOGIN and canonical stored source.
 * No tenant/person/purpose/TTL or arbitrary query port comes from the job DTO.
 * A failed or uncertain transaction escapes unchanged; this function never retries.
 */
export function createPublicationSourceScopeResolver(pool: Pool) {
  return async (sourceOutboxId: string): Promise<Readonly<PublicationWorkerSourceScope> | null> => {
    if (!uuid(sourceOutboxId)) return null;
    // Capture the scalar before the first await. A matching metadata object from
    // another source never substitutes for the separately claimed actual lease.
    const selected = sourceOutboxId.toLowerCase();
    return withTransaction(pool, async tx => {
      await tx.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
      const rows = await tx.query<Record<string, unknown>>(`SELECT tenant_id::text,
        source_outbox_id::text,recipient_person_id::text
        FROM public.seats_resolve_publication_worker_source($1::uuid)`, [selected]);
      if (rows.length === 0) return null;
      const row = rows[0];
      if (rows.length !== 1 || !row || Object.keys(row).length !== 3
        || !uuid(row.tenant_id) || !uuid(row.recipient_person_id)
        || row.source_outbox_id !== selected) throw new PublicationSourceScopeUnavailable();
      return Object.freeze({ tenantId: row.tenant_id, sourceOutboxId: selected,
        recipientPersonId: row.recipient_person_id });
    });
  };
}
