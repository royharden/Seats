/**
 * The member's saved home address (BL-022), owned by WP-04 (INT2 answer I-D16-answer-001 item 2:
 * WP-02's 0004_people has no address or place record). One row per member and ward, written only by
 * the member through saveHomeAddress; a request copies it into an immutable pickup snapshot, so a later
 * save never moves an existing pickup (`people.address_change`). WP-02 may read it later through this
 * interface; nothing else reads the table.
 */
import type { Tx } from "@seats/db";

export interface SavedAddress {
  personId: string;
  addressLine: string;
  revision: number;
}

export interface HomeAddressSource {
  read(tx: Tx, tenantId: string, personId: string): Promise<SavedAddress | null>;
}

export const homeAddressStore: HomeAddressSource = {
  async read(tx, tenantId, personId) {
    const rows = await tx.query<{ address_line: string; revision: number }>(
      `SELECT address_line, revision FROM home_address
       WHERE tenant_id = $1::uuid AND person_id = $2::uuid`,
      [tenantId, personId],
    );
    const row = rows[0];
    return row ? { personId, addressLine: row.address_line, revision: row.revision } : null;
  },
};
