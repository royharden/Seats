import type { PublicationTx } from "./publication-sql.ts";
/** Caller holds canonical authority, occurrence/input and sorted resource locks.
 * Read-only: published withdrawal needs explicit same-Tx promise/grant revocation,
 * never a blanket commitment delete or a partial publication rewrite. */
export async function readSupplyPublicationCustody(tx: PublicationTx, input: {
  tenantId: string; occurrenceId: string; offerId: string; driverCommitmentId: string; vehicleCommitmentId: string;
}): Promise<"unpublished" | "published" | "unavailable"> {
  const key = Object.freeze({ ...input });
  try {
    const rows = await tx.query<{ driver_commitment_id: string; vehicle_commitment_id: string; published: boolean }>(`SELECT l.driver_commitment_id::text,l.vehicle_commitment_id::text,
      EXISTS(SELECT 1 FROM dispatch_route r JOIN dispatch_assignment_leg a ON a.tenant_id=r.tenant_id AND a.route_id=r.route_id
        AND a.occurrence_id=r.occurrence_id AND a.direction=r.direction
        WHERE r.tenant_id=o.tenant_id AND r.occurrence_id=o.occurrence_id AND r.offer_id=o.offer_id AND a.active
          AND r.driver_commitment_id=l.driver_commitment_id AND r.vehicle_commitment_id=l.vehicle_commitment_id) AS published
      FROM supply_offer o JOIN supply_offer_leg l ON l.tenant_id=o.tenant_id AND l.offer_id=o.offer_id
      WHERE o.tenant_id=$1::uuid AND o.occurrence_id=$2::uuid AND o.offer_id=$3::uuid
        AND l.driver_commitment_id=$4::uuid AND l.vehicle_commitment_id=$5::uuid`,
      [key.tenantId, key.occurrenceId, key.offerId, key.driverCommitmentId, key.vehicleCommitmentId]);
    if (rows.length !== 1 || rows[0]?.driver_commitment_id !== key.driverCommitmentId || rows[0].vehicle_commitment_id !== key.vehicleCommitmentId || typeof rows[0].published !== "boolean") return "unavailable";
    return rows[0].published ? "published" : "unpublished";
  } catch {
    // SQL failure aborts the transaction. Escapes to the caller's outer rollback;
    // never execute another write in an already failed transaction.
    throw new Error("Publication custody storage unavailable; rollback required");
  }
}
