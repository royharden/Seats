/** Stored-plan read tuple for D34 and current remaining-route validator for D35.
 * Neither caller IDs nor stored validation/ACK flags confer audience authority. */
import type { PublicationTx } from "./publication-sql.ts";
import type { SundayKey } from "./sunday-publication.ts";
import type { CurrentRouteInput, MatchInput } from "../../../matching/src/types.ts";
import { routeInput, segmentContext } from "../../../matching/src/candidates.ts";
import { routeSegments, withoutPerson } from "../../../policy/src/route.ts";
import { combine, evaluateSegment } from "../../../policy/src/segment.ts";

export interface PublicationReadGrant extends SundayKey {
  actorId: string;
  audience: "leader" | "driver" | "requester";
  personIds: readonly string[]; // Current server-resolved scope, never a browser roster.
  authorityRevision: string;
}
interface PublicationLegRow extends Record<string, unknown> {
  request_id: string; direction: "outbound" | "return"; driver_person_id: string;
  route_id: string; assignment_id: string;
  ack_status: "acknowledged" | "not_acknowledged";
}
export interface PublicationLegView {
  requestId: string; direction: "outbound" | "return"; driverPersonId: string;
  routeId: string; assignmentId: string; planRevision: string;
  ackStatus: "acknowledged" | "not_acknowledged";
}
export type CurrentPublicationView =
  | { kind: "no_plan"; inputVersion: string; planRevision: "0" }
  | { kind: "published"; planId: string; planRevision: string; inputVersion: string; legs: PublicationLegView[]; unmet: readonly { legId: string; reason: string; owner: string }[] };

export async function readCurrentPublication(tx: PublicationTx, key: SundayKey,
  currentAudience: (tx: PublicationTx, key: SundayKey) => Promise<PublicationReadGrant | null>): Promise<CurrentPublicationView | null> {
  const grant = await currentAudience(tx, key);
  if (!grant || grant.tenantId !== key.tenantId || grant.occurrenceId !== key.occurrenceId || !grant.authorityRevision) return null;
  const context = await tx.query<{ tenant_id: string; actor_id: string }>("SELECT current_setting('seats.tenant_id',true) AS tenant_id,current_setting('seats.actor_id',true) AS actor_id");
  if (context[0]?.tenant_id !== key.tenantId || context[0]?.actor_id !== grant.actorId) return null;
  const rows = await tx.query<{ publication_revision: number; input_version: number; plan_id: string | null; result: { unmet: { legId: string; reason: string; owner: string }[] } | null }>(
    `SELECT o.publication_revision,o.input_version,p.plan_id::text,q.result FROM occurrence o
     LEFT JOIN dispatch_plan p ON p.tenant_id=o.tenant_id AND p.occurrence_id=o.occurrence_id AND p.plan_revision=o.publication_revision
     LEFT JOIN dispatch_proposal q ON q.tenant_id=p.tenant_id AND q.occurrence_id=p.occurrence_id AND q.proposal_id=p.proposal_id
     WHERE o.tenant_id=$1::uuid AND o.occurrence_id=$2::uuid`, [key.tenantId,key.occurrenceId]);
  const row=rows[0]; if (!row || !Number.isSafeInteger(row.publication_revision) || row.publication_revision < 0 || !Number.isSafeInteger(row.input_version) || row.input_version < 0) return null;
  const stillAuthorized=async()=>{
    const after=await currentAudience(tx,key);
    return after!==null && after.authorityRevision===grant.authorityRevision && after.actorId===grant.actorId && after.tenantId===key.tenantId
      && after.occurrenceId===key.occurrenceId && after.audience===grant.audience && JSON.stringify([...after.personIds].sort())===JSON.stringify([...grant.personIds].sort());
  };
  if (row.publication_revision === 0) return await stillAuthorized() ? { kind:"no_plan",planRevision:"0",inputVersion:String(row.input_version) } : null;
  if (!row.plan_id || !row.result) return null; // Missing persisted header is not an empty plan.
  const legs = await tx.query<PublicationLegRow>(`SELECT a.request_id::text,a.direction,r.driver_person_id::text,r.route_id::text,a.assignment_id::text,
    CASE WHEN k.acknowledged_at IS NULL THEN 'not_acknowledged' ELSE 'acknowledged' END AS ack_status
    FROM dispatch_assignment_leg a JOIN dispatch_route r ON r.tenant_id=a.tenant_id AND r.route_id=a.route_id
    LEFT JOIN dispatch_driver_ack k ON k.tenant_id=r.tenant_id AND k.route_id=r.route_id AND k.plan_id=r.plan_id AND k.driver_person_id=r.driver_person_id
    WHERE a.tenant_id=$1::uuid AND a.occurrence_id=$2::uuid AND a.active AND r.plan_id=$3::uuid
    AND ($4='leader' OR ($4='driver' AND r.driver_person_id=ANY($5::uuid[])) OR ($4='requester' AND EXISTS
      (SELECT 1 FROM dispatch_assignment_person ap WHERE ap.tenant_id=a.tenant_id AND ap.assignment_id=a.assignment_id AND ap.active AND ap.person_id=ANY($5::uuid[]))))
    ORDER BY a.request_id,a.direction`, [key.tenantId,key.occurrenceId,row.plan_id,grant.audience,[...grant.personIds]]);
  const final=await tx.query<{ publication_revision:number; input_version:number }>("SELECT publication_revision,input_version FROM occurrence WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid",[key.tenantId,key.occurrenceId]);
  if (!await stillAuthorized() || final[0]?.publication_revision!==row.publication_revision || final[0]?.input_version!==row.input_version) return null;
  // Current unmet reasons can reveal blocks: only the scoped leader gets this
  // privileged operational tuple. Requester/driver use their own neutral status projection.
  return { kind:"published",planId:row.plan_id,planRevision:String(row.publication_revision),inputVersion:String(row.input_version),
    legs:legs.map(l=>({requestId:l.request_id,direction:l.direction,driverPersonId:l.driver_person_id,routeId:l.route_id,assignmentId:l.assignment_id,
      planRevision:String(row.publication_revision),ackStatus:l.ack_status})),
    unmet:grant.audience==="leader" ? row.result.unmet.map((u)=>({ ...u, reason:u.reason==="policy_denied" ? "no_compatible_seat" : u.reason })) : [] };
}

/** D35 passes actual current same-Tx input and server-read progress. No stored
 * allow flag is consumed; every actual remaining segment is evaluated again. */
export function validateCurrentRemainingRoute(input: MatchInput, current: {
  inputVersion: string; progressVersion: string; expectedProgressVersion: string;
  offerId: string; legIds: readonly string[]; departedStops: number | null; removedPersonIds: readonly string[];
}) {
  if (input.inputVersion!==current.inputVersion || current.progressVersion!==current.expectedProgressVersion) return { ok:false as const,reason:"stale_progress" as const };
  const offer=input.offers.find((o)=>o.offerId===current.offerId);
  const legs=current.legIds.map((id)=>input.legs.find((l)=>l.legId===id));
  if (!offer || legs.some((l)=>!l) || current.departedStops===null || !Number.isInteger(current.departedStops) || current.departedStops<0) return {ok:false as const,reason:"missing_fact" as const};
  let route=routeInput(offer,legs as NonNullable<typeof legs[number]>[]);
  for (const id of current.removedPersonIds) route=withoutPerson(route,id);
  const segments=routeSegments(route);
  if (current.departedStops>=segments.length) return {ok:false as const,reason:"missing_fact" as const};
  const context=segmentContext(input,offer,legs as NonNullable<typeof legs[number]>[]);
  const decisions=segments.slice(current.departedStops).map((s)=>evaluateSegment(s.aboard.map((id)=>route.occupants[id]!),context));
  const decision=combine(decisions.map((d)=>d.overall));
  return {ok:decision==="allow",decision,segments:decisions,validationScope:"remaining_segment_policy_only" as const};
}

/** Full current route policy check, deliberately stronger than a remaining-only
 * check when no trustworthy progress observation is available. It infers no
 * departed-stop count; source/time/custody checks belong to the caller. */
export function validateCurrentCompleteRoutePolicy(input:CurrentRouteInput,offerId:string,legIds:readonly string[]) {
 const offer=input.offers.find(o=>o.offerId===offerId);
 const legs=legIds.map(id=>input.legs.find(l=>l.legId===id));
 if(!offer || !legIds.length || new Set(legIds).size!==legIds.length || legs.some(l=>!l))return null;
 const current=legs as NonNullable<typeof legs[number]>[];
 const route=routeInput(offer,current),context=segmentContext(input,offer,current);
 const segments=routeSegments(route).map(s=>evaluateSegment(s.aboard.map(id=>route.occupants[id]!),context));
 return {overall:combine(segments.map(s=>s.overall)),segments};
}
