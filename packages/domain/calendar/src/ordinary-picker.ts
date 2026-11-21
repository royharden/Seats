import type { Tx } from "@seats/db";
import type { AuthorizedContext } from "@seats/shared";
export interface OrdinaryOccurrence {
  occurrenceId: string; label: string; kind: "sunday"; localDate: string; startLocal: string;
  timezone: string; destination: string; status: "scheduled" | "cancelled" | "no_meeting";
  revision: number; inputVersion: string;
}
export function ordinaryDateRange(from: unknown, to: unknown): from is string {
  const date = (value: unknown): value is string => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && !value.startsWith("0000") && Number.isFinite(Date.parse(`${value}T00:00:00Z`))
    && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
  return date(from) && date(to) && from <= to;
}
/** Server-authorized ID set comes from currentAuthorizedOccurrences, not URL
 * IDs, membership alone or a configured fictional Sunday. Uses 0006+0010 only. */
export async function readOrdinaryOccurrences(tx: Tx, actor: AuthorizedContext, from: string, to: string,
  authorizedIds: readonly string[]): Promise<OrdinaryOccurrence[]> {
  if (!ordinaryDateRange(from, to)) throw new Error("Invalid ordinary occurrence date range.");
  if (!authorizedIds.length) return [];
  return tx.query<OrdinaryOccurrence & Record<string, unknown>>(
    `/* calendar:ordinary-picker */ SELECT o.occurrence_id::text AS "occurrenceId",s.label,o.kind,
      o.local_date::text AS "localDate",to_char(o.start_local,'HH24:MI') AS "startLocal",
      t.timezone,o.venue AS destination,o.status,o.revision,o.input_version::text AS "inputVersion"
     FROM occurrence o JOIN event_series s ON s.tenant_id=o.tenant_id AND s.series_id=o.series_id AND s.kind=o.kind
     JOIN tenant t ON t.tenant_id=o.tenant_id
     JOIN membership m ON m.tenant_id=o.tenant_id AND m.person_id=$2::uuid
     WHERE o.tenant_id=$1::uuid AND o.local_date BETWEEN $3::date AND $4::date
       AND o.occurrence_id=ANY($5::uuid[]) AND o.kind='sunday' AND s.kind='sunday'
       AND o.tenant_id=NULLIF(current_setting('seats.tenant_id',true),'')::uuid
       AND m.person_id=NULLIF(current_setting('seats.actor_id',true),'')::uuid AND 'member'=ANY(m.capabilities)
     ORDER BY o.local_date,o.start_local,o.occurrence_id`, [actor.tenantId, actor.actorId, from, to, [...authorizedIds]]);
}
