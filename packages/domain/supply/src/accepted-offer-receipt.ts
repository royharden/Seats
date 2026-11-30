import type { Tx } from "@seats/db";

export const SUPPLY_ACCEPTED_RECEIPT_SQL = `SELECT r.command_id::text, b.outbox_id::text,
 r.result->'eventRevision' AS event_revision, r.result->>'eventPreviewDigest' AS event_digest,
 r.committed_version, r.created_at::text AS committed_at
 FROM command_receipt r JOIN domain_outbox b
 ON b.tenant_id = r.tenant_id AND b.command_id = r.command_id
 WHERE r.tenant_id = $1::uuid AND r.actor_id = $2::uuid
 AND r.result->>'family' = 'committed'
 AND r.result->>'commandId' = r.command_id::text
 AND r.result->>'committedVersion' = r.committed_version::text
 AND r.result->'value'->>'offerId' = $3
 AND r.result->'value'->>'vehicleId' = $4
 AND r.result->'value'->'legs' = $6::jsonb
 AND r.result->>'outboxId' = b.outbox_id::text
 AND b.intent = 'supply.offer_confirmed'
 AND b.payload->>'offer_id' = $3 AND b.payload->>'occurrence_id' = $5
 AND b.payload->'legs' = $6::jsonb`;

export async function currentEventOfferReceipt(tx: Tx, tenant: string, occurrence: string, driver: string,
  offer: {offer_id:string; vehicle_id:string; legs:readonly string[]}, revision: number, digest: string) {
  const rows = await tx.query(SUPPLY_ACCEPTED_RECEIPT_SQL,
    [tenant, driver, offer.offer_id, offer.vehicle_id, occurrence, JSON.stringify([...offer.legs].sort())]);
  return rows.length === 1 && rows[0]?.event_revision === revision && rows[0]?.event_digest === digest;
}
