import type { Tx } from "@seats/db";

/** How far ahead of the ward's own today a Sunday row is made on demand. */
export const ORDINARY_SUNDAY_HORIZON_DAYS = 56;

/**
 * Makes the ward's upcoming ordinary Sundays exist. Nothing else creates them yet: the weekly
 * scheduler that will own this is WP-06, and until it runs a ward with a Sunday series had no
 * Sunday anyone could request or offer for. Called by the ordinary date picker inside the member's
 * own transaction (ward context already set, forced RLS applies).
 *
 * One row per (series, Sunday) from the series' current start and venue, only for dates from the
 * ward's local today up to the horizon and not before the series takes effect. The unique key
 * (tenant, series, local_date) makes it idempotent and safe under concurrent readers. It never
 * touches an existing row, so a cancelled or revised Sunday stays as it is. The asked range is
 * clamped in SQL, so a wide range cannot make more than nine rows.
 */
export async function ensureOrdinarySundays(tx: Tx, tenantId: string, from: string, to: string): Promise<number> {
  const rows = await tx.query<{ occurrence_id: string }>(
    `/* calendar:ordinary-materialize */
     INSERT INTO occurrence (tenant_id, occurrence_id, series_id, local_date, start_local, venue, status, revision, kind)
     SELECT s.tenant_id, gen_random_uuid(), s.series_id, d.day::date, s.start_local, s.venue, 'scheduled', 1, 'sunday'
     FROM event_series s
     JOIN tenant t ON t.tenant_id = s.tenant_id
     CROSS JOIN LATERAL generate_series(
       GREATEST($2::date, (clock_timestamp() AT TIME ZONE t.timezone)::date, s.effective_from)::timestamp,
       LEAST($3::date, (clock_timestamp() AT TIME ZONE t.timezone)::date + ${ORDINARY_SUNDAY_HORIZON_DAYS})::timestamp,
       interval '1 day') AS d(day)
     WHERE s.tenant_id = $1::uuid AND s.kind = 'sunday'
       AND s.tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid
       AND extract(isodow FROM d.day) = 7
     ON CONFLICT (tenant_id, series_id, local_date) DO NOTHING
     RETURNING occurrence_id::text`,
    [tenantId, from, to],
  );
  return rows.length;
}
