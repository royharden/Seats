import type { Tx } from "@seats/db";
import { captureCalendarReadQuery,calendarReadQueryIsCurrent,calendarReadSingleRow,lockOccurrence,readOccurrence,type OccurrenceRecord } from "./store.ts";
const APPLY = Reflect.apply;
/** Existing Sunday base read plus explicit event metadata. Bootstrap uses this
 * adapter after the proposed SQL lands; no date/day-of-week inference of kind. */
export async function readCoordinatedOccurrence(tx:Tx,tenantId:string,id:string,lock=false):Promise<OccurrenceRecord|null>{
  const query=captureCalendarReadQuery(tx);if(!query)return null;
  const occurrence=await (lock?lockOccurrence:readOccurrence)(tx,tenantId,id);if(!occurrence||!calendarReadQueryIsCurrent(tx,query))return null;
  // 0006 predates one-off metadata and stores Sunday occurrences only. Read its
  // established kind without referencing a not-yet-installed additive column.
  // A present but NULL/invalid kind stays unknown; it cannot fall back to Sunday.
  const rows=await APPLY(query,tx,["SELECT CASE WHEN to_jsonb(o) ? 'kind' THEN to_jsonb(o)->>'kind' ELSE 'sunday' END AS kind FROM occurrence o WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid",[tenantId,id]]) as {kind:"sunday"|"one_off"|null}[];
  if(!calendarReadQueryIsCurrent(tx,query))return null;
  const kind=calendarReadSingleRow(rows)?.kind;
  if(kind==="sunday"){
    const result:OccurrenceRecord={...occurrence,kind:"sunday"};
    return calendarReadQueryIsCurrent(tx,query)?result:null;
  }
  if(kind!=="one_off"||!calendarReadQueryIsCurrent(tx,query))return null;
  // Keep this adapter's original query/receiver through metadata materialization.
  // The ordinary event helper projects raw rows before it can reject executable data.
  const eventRows=await APPLY(query,tx,[
    `SELECT o.occurrence_id::text,o.revision,o.input_version,o.status,e.draft,e.preview_digest FROM occurrence o
     JOIN one_off_event e ON e.tenant_id=o.tenant_id AND e.occurrence_id=o.occurrence_id
     WHERE o.tenant_id=$1::uuid AND o.occurrence_id=$2::uuid AND o.kind='one_off'`,[tenantId,id]]);
  if(!calendarReadQueryIsCurrent(tx,query))return null;
  const event=calendarReadSingleRow(eventRows);
  if(!event||event.revision!==occurrence.revision||event.input_version!==occurrence.inputVersion)return null;
  const draft=event.draft;
  if(!draft||typeof draft!=="object"||Array.isArray(draft))return null;
  const metadata=draft as Record<string,unknown>,deadlines=metadata.deadlines;
  if(typeof metadata.timezone!=="string"||!deadlines||typeof deadlines!=="object"||Array.isArray(deadlines))return null;
  const d=deadlines as Record<string,unknown>;
  if(typeof d.requestOpensAt!=="string"||typeof d.confirmationClosesAt!=="string"||typeof d.publishAt!=="string"||typeof d.requestClosesAt!=="string")return null;
  const result:OccurrenceRecord={...occurrence,kind:"one_off",timeZone:metadata.timezone,eventDeadlines:{
    requestOpensAt:d.requestOpensAt,confirmationClosesAt:d.confirmationClosesAt,publishAt:d.publishAt,requestClosesAt:d.requestClosesAt}};
  return calendarReadQueryIsCurrent(tx,query)?result:null;
}
export const lockCoordinatedOccurrence=(tx:Tx,tenantId:string,id:string)=>readCoordinatedOccurrence(tx,tenantId,id,true);
/** Community member event picker, never public discovery or a rider directory. */
export async function listCoordinatedEvents(tx:Tx,tenantId:string,actorId:string,from:string,to:string,authorizedOccurrenceIds:readonly string[],kind?:"one_off"){
  if(authorizedOccurrenceIds.length===0)return[];
  return tx.query<{occurrenceId:string;label:string;kind:"sunday"|"one_off";localDate:string;startLocal:string;timezone:string;destination:string;revision:number;inputVersion:string;status:string}>(
    `SELECT o.occurrence_id::text AS "occurrenceId",
      CASE WHEN o.kind='one_off' THEN e.draft->>'label' ELSE s.label END AS label,o.kind,o.local_date::text AS "localDate",
      to_char(o.start_local,'HH24:MI') AS "startLocal",COALESCE(e.timezone,t.timezone) AS timezone,
      o.venue AS destination,o.revision,o.input_version::text AS "inputVersion",o.status
     FROM occurrence o JOIN tenant t ON t.tenant_id=o.tenant_id
     JOIN event_series s ON s.tenant_id=o.tenant_id AND s.series_id=o.series_id
     JOIN membership m ON m.tenant_id=o.tenant_id AND m.person_id=$2::uuid
     LEFT JOIN one_off_event e ON e.tenant_id=o.tenant_id AND e.occurrence_id=o.occurrence_id
     WHERE o.tenant_id=$1::uuid AND o.local_date BETWEEN $3::date AND $4::date
       AND ($6::text IS NULL OR o.kind=$6)
       AND 'member'=ANY(m.capabilities)
       AND (o.kind='sunday' OR (o.kind='one_off' AND e.occurrence_id IS NOT NULL AND (
         'super-leader'=ANY(m.capabilities)
         OR EXISTS (SELECT 1 FROM occurrence_member_grant g WHERE g.tenant_id=o.tenant_id
           AND g.occurrence_id=o.occurrence_id AND g.person_id=m.person_id AND g.revoked_at IS NULL)
         OR EXISTS (SELECT 1 FROM ride_request r WHERE r.tenant_id=o.tenant_id
           AND r.occurrence_id=o.occurrence_id AND r.requested_by=m.person_id)
         OR EXISTS (SELECT 1 FROM supply_offer so WHERE so.tenant_id=o.tenant_id
           AND so.occurrence_id=o.occurrence_id AND so.driver_person_id=m.person_id))))
       AND o.occurrence_id=ANY($5::uuid[])
       AND m.person_id=NULLIF(current_setting('seats.actor_id',true),'')::uuid
       AND o.tenant_id=NULLIF(current_setting('seats.tenant_id',true),'')::uuid
     ORDER BY o.local_date,o.start_local,o.occurrence_id`,[tenantId,actorId,from,to,authorizedOccurrenceIds,kind??null]);
}
