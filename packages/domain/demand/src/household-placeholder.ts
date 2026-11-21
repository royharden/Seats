/**
 * PLACEHOLDER household scope for WP-04 (standing-orders addition 002/005 item 3).
 * Answers only "may this requester name this rider on a request". It reads the
 * household_member_placeholder table from sql/proposed-demand.sql, not WP-02's
 * household/guardian records. Hardening replaces it with the WP-02 package; a household
 * relation alone is not guardianship and grants no contact or consent authority.
 */
import type { Tx } from "@seats/db";

export interface HouseholdScope {
  mayName(tx: Tx, tenantId: string, requesterId: string, riderId: string, on: string): Promise<boolean>;
  sameHousehold(tx: Tx, tenantId: string, personId: string, otherId: string): Promise<boolean>;
}

async function shareHousehold(tx: Tx, tenantId: string, left: string, right: string): Promise<boolean> {
  if (left === right) {
    return true;
  }
  const rows = await tx.query<{ found: number }>(
    `SELECT 1 AS found
     FROM household_member_placeholder a
     JOIN household_member_placeholder b
       ON b.tenant_id = a.tenant_id AND b.household_id = a.household_id
     WHERE a.tenant_id = $1::uuid AND a.person_id = $2::uuid AND b.person_id = $3::uuid
     LIMIT 1`,
    [tenantId, left, right],
  );
  return rows.length > 0;
}

export const householdPlaceholder: HouseholdScope = {
  mayName: shareHousehold,
  sameHousehold: shareHousehold,
};
