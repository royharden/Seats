/**
 * PLACEHOLDER ride history for WP-04 (standing-orders addition 002/005 item 3).
 * Explicit fictional/residual compatibility for the four-week Saturday ask audience
 * (`rule.rider_ask_audience`). Reads recent_ride_placeholder instead of WP-07 assignments /
 * WP-10 ride history. These fixture dates are not authoritative attendance or completed rides.
 */
import type { Tx } from "@seats/db";

export type RecentRideResult = { kind: "known"; personIds: readonly string[] } | { kind: "unavailable" };

export interface RecentRideSource {
  ridersInFourWeeksBefore(tx: Tx, tenantId: string, sundayLocalDate: string): Promise<RecentRideResult>;
}

export const recentRidesPlaceholder: RecentRideSource = {
  async ridersInFourWeeksBefore(tx, tenantId, sundayLocalDate) {
    const rows = await tx.query<{ person_id: string }>(
      `SELECT DISTINCT person_id::text FROM recent_ride_placeholder
       WHERE tenant_id = $1::uuid
         AND local_date >= $2::date - 28
         AND local_date < $2::date
       ORDER BY 1`,
      [tenantId, sundayLocalDate],
    );
    return { kind: "known", personIds: rows.map((row) => row.person_id) };
  },
};
