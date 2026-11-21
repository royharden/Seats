import type { Tx } from "@seats/db";
import type { AuthorizedContext } from "@seats/shared";

interface EventWindow { opens: number; closes: number; timezone: string; digest: string }
type EventAccess = { family: "ready"; window: EventWindow } | { family: "missing_fact" | "forbidden" };

/** Event revisions and audience changes are serialized by the caller's current-purpose and occurrence locks. */
export async function readEventOfferWindow(tx: Tx, actor: AuthorizedContext, occurrenceId: string, revision: number): Promise<EventAccess> {
  const rows = await tx.query<{opens: Date | null; closes: Date | null; timezone: string | null; digest: string | null}>(`
    /* supply:event-offer-window */
    SELECT e.driver_offer_opens_at AS opens,e.driver_offer_closes_at AS closes,e.timezone,e.preview_digest AS digest
    FROM occurrence o JOIN membership m ON m.tenant_id=o.tenant_id AND m.person_id=$2::uuid
    LEFT JOIN (one_off_event e JOIN one_off_event_revision v ON v.tenant_id=e.tenant_id
      AND v.occurrence_id=e.occurrence_id AND v.preview_digest=e.preview_digest AND v.status='scheduled' AND v.revision=$4)
      ON e.tenant_id=o.tenant_id AND e.occurrence_id=o.occurrence_id
    WHERE o.tenant_id=$1::uuid AND o.occurrence_id=$3::uuid AND o.kind='one_off' AND o.revision=$4
      AND o.tenant_id=NULLIF(current_setting('seats.tenant_id',true),'')::uuid
      AND m.person_id=NULLIF(current_setting('seats.actor_id',true),'')::uuid AND 'member'=ANY(m.capabilities)
      AND ('super-leader'=ANY(m.capabilities) OR EXISTS(SELECT 1 FROM occurrence_member_grant g
        WHERE g.tenant_id=o.tenant_id AND g.occurrence_id=o.occurrence_id AND g.person_id=m.person_id AND g.revoked_at IS NULL))`,
    [actor.tenantId,actor.actorId,occurrenceId,revision]);
  if (rows.length !== 1) return {family:"forbidden"};
  const row = rows[0]!;
  const opens = row.opens instanceof Date ? row.opens.getTime() : NaN;
  const closes = row.closes instanceof Date ? row.closes.getTime() : NaN;
  if (!Number.isFinite(opens) || !Number.isFinite(closes) || opens >= closes ||
      !row.timezone || !row.digest || !/^[a-f0-9]{64}$/.test(row.digest)) return {family:"missing_fact"};
  try { new Intl.DateTimeFormat("en", {timeZone:row.timezone}); }
  catch { return {family:"missing_fact"}; }
  return {family:"ready",window:{opens,closes,timezone:row.timezone,digest:row.digest}};
}

export function eventAcceptsOffer(window: EventWindow, instant: Date): boolean {
  return window.opens <= instant.getTime() && instant.getTime() < window.closes;
}
