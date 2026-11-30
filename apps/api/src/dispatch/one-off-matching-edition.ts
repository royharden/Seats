import { databaseTimestampMicros } from "../../../../packages/shared/src/database-clock.ts";
import {parseOneOffEventDraft,previewOneOffEvent} from "../../../../packages/domain/calendar/src/one-off-event.ts";
import type {PublicationTx} from "../../../../packages/domain/dispatch/src/publication-sql.ts";

export interface MatchingEventEdition {
  tenantId:string;
  occurrenceId:string;
  occurrenceRevision:number;
  inputVersion:number;
  previewDigest:string;
}

// The numbered calendar projection and its immutable revision must agree on the
// same occurrence. Explicit event timezone applies even when the ward differs.
export const MATCHING_EVENT_SQL = `/* matching23:event-edition */
 SELECT o.tenant_id::text,o.occurrence_id::text,o.revision,o.input_version,e.preview_digest,h.draft,
   to_char(h.recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS recorded_at
 FROM public.occurrence o JOIN public.one_off_event e USING(tenant_id,occurrence_id)
 JOIN public.one_off_event_revision h ON h.tenant_id=o.tenant_id AND h.occurrence_id=o.occurrence_id AND h.revision=o.revision
 JOIN public.dispatch_planning_context c ON c.tenant_id=o.tenant_id AND c.occurrence_id=o.occurrence_id
 WHERE o.tenant_id=$1::uuid AND o.occurrence_id=$2::uuid AND o.revision=$3 AND o.input_version=$4
   AND e.preview_digest=$5 AND e.kind='one_off' AND o.kind=e.kind AND o.status='scheduled' AND h.status=o.status
   AND e.preview_digest=h.preview_digest AND e.draft=h.draft AND NOT c.held AND c.event_publish_before=e.publish_at
   AND o.local_date=(e.draft->>'localDate')::date AND o.start_local=(e.draft->>'startLocal')::time
   AND e.timezone=e.draft->>'timezone' AND e.starts_at=((o.local_date+o.start_local) AT TIME ZONE e.timezone)
   AND e.ends_at=e.starts_at+(e.draft->>'durationMinutes')::integer*interval '1 minute'
   AND e.destination_place_id=e.draft#>>'{destination,placeId}' AND e.destination_revision=(e.draft#>>'{destination,revision}')::integer
   AND e.request_opens_at=(e.draft#>>'{deadlines,requestOpensAt}')::timestamptz
   AND e.confirmation_closes_at=(e.draft#>>'{deadlines,confirmationClosesAt}')::timestamptz
   AND e.publish_at=(e.draft#>>'{deadlines,publishAt}')::timestamptz AND e.request_closes_at=(e.draft#>>'{deadlines,requestClosesAt}')::timestamptz
   AND e.driver_offer_opens_at=(e.draft#>>'{driverOfferWindow,opensAt}')::timestamptz
   AND e.driver_offer_closes_at=(e.draft#>>'{driverOfferWindow,closesAt}')::timestamptz
   AND e.insertion_opens_at IS NOT DISTINCT FROM (e.draft#>>'{insertionWindow,opensAt}')::timestamptz
   AND e.insertion_closes_at IS NOT DISTINCT FROM (e.draft#>>'{insertionWindow,closesAt}')::timestamptz
   AND current_setting('seats.tenant_id',true)=o.tenant_id::text AND current_setting('transaction_isolation')='read committed'
   AND clock_timestamp()<e.publish_at`;

export async function readMatchingEventEdition(tx:PublicationTx,selected:Readonly<MatchingEventEdition>) {
  const {tenantId,occurrenceId,occurrenceRevision,inputVersion,previewDigest}=selected;
  const rows=await tx.query<{tenant_id:string;occurrence_id:string;revision:number;input_version:number;
    preview_digest:string;draft:unknown;recorded_at:string}>(MATCHING_EVENT_SQL,[tenantId,occurrenceId,occurrenceRevision,inputVersion,previewDigest]);
  const row=rows[0];
  if(rows.length!==1 || !row || row.tenant_id!==tenantId || row.occurrence_id!==occurrenceId || row.revision!==occurrenceRevision
    || row.input_version!==inputVersion || row.preview_digest!==previewDigest) return null;
  const preview=previewOneOffEvent(parseOneOffEventDraft(row.draft),row.recorded_at);
  return preview.digest===previewDigest ? preview.tuple : null;
}

export function matchesEventCutoff(storedCutoff: unknown, previewCutoff: string): boolean {
  const stored = databaseTimestampMicros(storedCutoff);
  return stored !== null && stored === databaseTimestampMicros(previewCutoff);
}
