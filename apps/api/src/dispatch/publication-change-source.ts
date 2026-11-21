/** Actual persisted old/new promise comparison, not a client changeClass DTO.
 * Requires canonical current recipient facts and D56's real prior-submission
 * reader, on the caller's held ORIGINAL producer Tx. Unknown always holds;
 * never infer first_assignment from missing/ambiguous/uncertain history.
 * No pool, transaction, grant, notice insertion or provider call is created.
 */
import type { FastifyRequest } from "fastify";
import type { RouteDeps } from "../platform/session.ts";
import type { PublicationTx } from "../../../../packages/domain/dispatch/src/publication-sql.ts";
import { PublicationUnavailable, type SundayKey } from "../../../../packages/domain/dispatch/src/sunday-publication.ts";
import { classifyPersistedPublicationPromises, type PersistedPublicationPromise } from "../../../../packages/domain/dispatch/src/publication-change.ts";
import { readPriorPublicationSubmission, type PriorPublicationNoticeKey, type PriorPublicationSubmission } from "../../../../packages/domain/messaging/src/prior-publication-submission.ts";
import { canonicalDigest } from "../../../../packages/shared/src/digest.ts";
import { createOriginalRequestProducerAuthority } from "./producer-authority.ts";
import { readCurrentDatabaseClock } from "./current-database-clock.ts";

export interface PublicationChangeSelection extends SundayKey {
  currentPlanId: string; currentPlanRevision: string; currentOccurrenceRevision: string;
  currentAssignmentIds: readonly string[]; recipientPersonId: string;
  recipientAudience: "driver" | "requester"; direction: "outbound" | "return"; aboutPersonIds: readonly string[];
}
export interface CurrentPublicationRecipientObservation {
  tenantId: string; occurrenceId: string; recipientPersonId: string; recipientAudience: "driver" | "requester";
  direction: "outbound" | "return"; aboutPersonIds: readonly string[];
  contactRevision: string; consentRevision: string; recipientAuthorityRevision: string;
  observedAt: string; validUntil: string;
}
export interface CurrentPublicationRecipientSource {
  /** Actual canonical current-recipient/contact/consent source, not metadata
   * copied from an old notice or browser. Its fact-specific bound must remain
   * valid at final NOW. D54/D53 own this real binding; missing source holds. */
  read(tx: PublicationTx, selection: Readonly<PublicationChangeSelection>): Promise<CurrentPublicationRecipientObservation | null>;
}
export type PublicationChangeObservation =
  | { kind: "unknown"; reason: "selection_unavailable" | "current_authority_unavailable" | "prior_notice_missing_or_ambiguous"
      | "prior_submission_unknown" | "recipient_epoch_unreconciled" | "promise_source_unavailable" | "source_changed" | "expired_observation" }
  | { kind: "unchanged"; sourceRevision: string; observedAt: string }
  | { kind: "classified"; changeClass: "changed_pickup" | "other_plan_change"; sourceRevision: string; observedAt: string;
      priorSubmission: { sourceOutboxId: string; intentId: string; attemptId: string; status: "provider_accepted" | "delivered" } };
type Row = Record<string, unknown>;
const object = (v: unknown): v is Row => !!v && typeof v === "object" && !Array.isArray(v);
const uuid = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const positive = (v: unknown): v is string => typeof v === "string" && /^[1-9]\d*$/.test(v) && Number.isSafeInteger(Number(v));
const naturalDecimal = (v: unknown): v is string => typeof v === "string" && /^(0|[1-9]\d*)$/.test(v) && Number.isSafeInteger(Number(v));
const ids = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.every(uuid) && new Set(v).size === v.length;
const instant = (v: unknown): v is string => typeof v === "string" && Number.isFinite(Date.parse(v));
const sameIds = (a: readonly string[], b: readonly string[]) => a.length === b.length && canonicalDigest([...a].sort()) === canonicalDigest([...b].sort());
const unknown = (reason: Extract<PublicationChangeObservation, { kind: "unknown" }>["reason"]): PublicationChangeObservation => ({ kind: "unknown", reason });
const withoutClock = <T extends { observedAt: string }>(v: T) => { const { observedAt: _clock, ...rest } = v; return rest; };
export const PUBLICATION_CHANGE_CONTEXT_SQL = `SELECT current_setting('seats.tenant_id',true) AS tenant_id,
 current_setting('seats.actor_id',true) AS actor_id,current_setting('transaction_isolation') AS isolation,
 current_user AS actor_role,session_user AS login_role`;

/** Derive the PRIOR selector from actual stored notice/plan/link rows. No caller
 * chooses an outbox ID or treats a missing row as proof of a first notice. This
 * conservative slice requires the immediately preceding published plan; more
 * complicated history needs separately qualified evidence, not a guessed row. */
export const PRIOR_PUBLICATION_CHANGE_NOTICE_SQL = `/* dispatch:prior-change-notice */
 SELECT n.tenant_id::text,n.occurrence_id::text,n.outbox_id::text,n.plan_id::text,p.plan_revision::text,q.occurrence_revision::text,
 n.recipient_person_id::text,n.recipient_audience,n.params->>'leg' AS direction,
 ARRAY(SELECT s.person_id::text FROM dispatch_notice_subject s WHERE s.tenant_id=n.tenant_id AND s.source_outbox_id=n.outbox_id ORDER BY s.person_id) AS about_person_ids,
 ARRAY(SELECT a.assignment_id::text FROM dispatch_notice_assignment a WHERE a.tenant_id=n.tenant_id AND a.source_outbox_id=n.outbox_id ORDER BY a.assignment_id) AS assignment_ids,
 clock_timestamp()::text AS database_now
 FROM dispatch_publication_notice n JOIN dispatch_plan p ON p.tenant_id=n.tenant_id AND p.occurrence_id=n.occurrence_id AND p.plan_id=n.plan_id
 JOIN dispatch_proposal q ON q.tenant_id=p.tenant_id AND q.occurrence_id=p.occurrence_id AND q.proposal_id=p.proposal_id
 JOIN occurrence o ON o.tenant_id=n.tenant_id AND o.occurrence_id=n.occurrence_id
 JOIN dispatch_plan current_plan ON current_plan.tenant_id=o.tenant_id AND current_plan.occurrence_id=o.occurrence_id AND current_plan.plan_id=$9::uuid
 WHERE n.tenant_id=$1::uuid AND n.occurrence_id=$2::uuid AND o.status='scheduled' AND o.publication_revision=$3::integer
 AND current_plan.plan_revision=o.publication_revision AND p.plan_revision=current_plan.plan_revision-1 AND o.revision=$8::integer
 AND n.recipient_person_id=$4::uuid AND n.recipient_audience=$5 AND n.params->>'leg'=$6
 AND n.purpose IN('assignment','changed_assignment')
 AND ARRAY(SELECT s.person_id FROM dispatch_notice_subject s WHERE s.tenant_id=n.tenant_id AND s.source_outbox_id=n.outbox_id ORDER BY s.person_id)=$7::uuid[]`;

export const PERSISTED_PUBLICATION_PROMISES_SQL = `/* dispatch:persisted-change-promises */
 SELECT jsonb_build_object('tenantId',a.tenant_id::text,'occurrenceId',a.occurrence_id::text,'planId',r.plan_id::text,'planRevision',p.plan_revision::text,
 'assignmentId',a.assignment_id::text,'requestId',a.request_id::text,'direction',a.direction,'driverId',r.driver_person_id::text,'vehicleId',r.vehicle_id::text,
 'personIds',COALESCE((SELECT jsonb_agg(ap.person_id::text ORDER BY ap.person_id) FROM dispatch_assignment_person ap WHERE ap.tenant_id=a.tenant_id AND ap.assignment_id=a.assignment_id),'[]'::jsonb),
 'timing',jsonb_build_object('assignmentId',a.assignment_id::text,'stopPosition',a.stop_position,'departureAt',a.timing_departure_at::text,
 'pickupOffsetMinutes',a.promised_pickup_offset_minutes,'dropoffOffsetMinutes',a.promised_dropoff_offset_minutes,'readyFromAt',a.ready_from_at::text,
 'readyUntilAt',a.ready_until_at::text,'promisedLegEndAt',a.promised_leg_end_at::text,'timeZone',a.timing_timezone,'factId',a.timing_fact_id::text,
 'sourceRevision',a.timing_source_revision,'matrixRevision',a.timing_matrix_revision,'matrixDigest',a.timing_matrix_digest,'effectiveConfigRevision',a.timing_effective_config_revision,
 'policyRevision',a.timing_policy_revision,'policySourceRef',a.timing_policy_source_ref,'qualification',a.timing_qualification,'projectionRevision',a.timing_projection_revision),
 'stops',COALESCE((SELECT jsonb_agg(jsonb_build_object('position',s.position,'placeId',s.place_id,'revision',s.place_revision,'offsetMinutes',s.offset_minutes) ORDER BY s.position)
 FROM dispatch_stop s WHERE s.tenant_id=r.tenant_id AND s.route_id=r.route_id),'[]'::jsonb),
 'occupants',COALESCE((SELECT jsonb_agg(jsonb_build_object('segment',s.segment_index,'personId',s.person_id::text,'role',s.occupant_role) ORDER BY s.segment_index,s.person_id,s.occupant_role)
 FROM dispatch_segment_occupant s WHERE s.tenant_id=r.tenant_id AND s.route_id=r.route_id),'[]'::jsonb)) AS promise,
 a.active,(SELECT bool_and(ap.active) FROM dispatch_assignment_person ap WHERE ap.tenant_id=a.tenant_id AND ap.assignment_id=a.assignment_id) AS people_active,
 a.timing_revoked_at::text AS timing_revoked_at,q.occurrence_revision::text AS plan_occurrence_revision,
 q.input_version::text AS validated_input_version,q.progress_version::text AS validated_progress_version,
 o.revision::text AS current_occurrence_revision,o.publication_revision::text AS current_plan_revision,o.input_version::text,o.progress_version::text,o.status,
 current_setting('seats.tenant_id',true) AS context_tenant,current_setting('seats.actor_id',true) AS context_actor,
 current_setting('transaction_isolation') AS isolation,current_user AS actor_role,session_user AS login_role,clock_timestamp()::text AS database_now
 FROM dispatch_assignment_leg a JOIN dispatch_route r ON r.tenant_id=a.tenant_id AND r.occurrence_id=a.occurrence_id AND r.route_id=a.route_id AND r.direction=a.direction
 JOIN dispatch_plan p ON p.tenant_id=r.tenant_id AND p.occurrence_id=r.occurrence_id AND p.plan_id=r.plan_id
 JOIN dispatch_proposal q ON q.tenant_id=p.tenant_id AND q.occurrence_id=p.occurrence_id AND q.proposal_id=p.proposal_id
 JOIN occurrence o ON o.tenant_id=a.tenant_id AND o.occurrence_id=a.occurrence_id
 WHERE a.tenant_id=$1::uuid AND a.occurrence_id=$2::uuid AND a.assignment_id=ANY($3::uuid[]) AND r.plan_id=ANY($4::uuid[]) ORDER BY a.assignment_id`;

function normalizedPromise(value: unknown): PersistedPublicationPromise | null {
  if (!object(value) || !object(value.timing) || !Array.isArray(value.personIds) || !Array.isArray(value.stops) || !Array.isArray(value.occupants)) return null;
  const copy = structuredClone(value), timing = copy.timing as Row;
  for (const field of ["departureAt", "readyFromAt", "readyUntilAt", "promisedLegEndAt"]) {
    const v = timing[field]; if (!instant(v)) return null; timing[field] = new Date(v).toISOString();
  }
  // The domain comparison performs the full persisted timing digest, scalar,
  // route, occupant and lineage validation before returning any class.
  return copy as unknown as PersistedPublicationPromise;
}

export function createOriginalRequestPublicationChangeClassifier(deps: Pick<RouteDeps, "auth">,
  originalRequest: FastifyRequest, expected: SundayKey, recipients: CurrentPublicationRecipientSource) {
  const currentAuthority = createOriginalRequestProducerAuthority(deps, originalRequest, expected);
  if (typeof recipients?.read !== "function") throw new Error("Canonical current publication recipient source required");
  const readRecipient = recipients.read.bind(recipients);
  return async (tx: PublicationTx, submitted: PublicationChangeSelection): Promise<PublicationChangeObservation> => {
    const s = structuredClone(submitted);
    if (!s || ![s.tenantId,s.occurrenceId,s.currentPlanId,s.recipientPersonId].every(uuid) || !positive(s.currentPlanRevision)
      || Number(s.currentPlanRevision) < 2 || !positive(s.currentOccurrenceRevision) || !ids(s.currentAssignmentIds) || !ids(s.aboutPersonIds)
      || !["driver","requester"].includes(s.recipientAudience) || !["outbound","return"].includes(s.direction)) return unknown("selection_unavailable");
    Object.freeze(s.currentAssignmentIds); Object.freeze(s.aboutPersonIds); Object.freeze(s);
    const authority = structuredClone(await currentAuthority(tx, s));
    if (!authority || authority.entry !== "producer-session" || !instant(authority.validUntil)) return unknown("current_authority_unavailable");
    const context=await tx.query<Row>(PUBLICATION_CHANGE_CONTEXT_SQL),bound=context[0];
    if(context.length!==1||!bound||bound.tenant_id!==s.tenantId||bound.actor_id!==authority.actorId||bound.isolation!=="read committed"
      ||bound.actor_role!=="seats_app"||bound.login_role!=="seats_app")return unknown("current_authority_unavailable");
    const requireCurrent = async (actual: PublicationTx, key: Readonly<PriorPublicationNoticeKey>) => {
      if (actual !== tx || key.tenantId !== s.tenantId || key.occurrenceId !== s.occurrenceId) throw new PublicationUnavailable();
      const current = await currentAuthority(tx,s);
      if (!current || canonicalDigest(current) !== canonicalDigest(authority)) throw new PublicationUnavailable();
    };
    const observations: string[] = [];
    const resolvePrior = async (): Promise<PriorPublicationNoticeKey | null> => {
      const rows = await tx.query<Row>(PRIOR_PUBLICATION_CHANGE_NOTICE_SQL,[s.tenantId,s.occurrenceId,s.currentPlanRevision,s.recipientPersonId,
        s.recipientAudience,s.direction,[...s.aboutPersonIds].sort(),s.currentOccurrenceRevision,s.currentPlanId]);
      const r=rows[0];
      if(rows.length!==1||!r||r.tenant_id!==s.tenantId||r.occurrence_id!==s.occurrenceId||!uuid(r.outbox_id)||!uuid(r.plan_id)
        ||r.plan_id===s.currentPlanId||!positive(r.plan_revision)||Number(r.plan_revision)+1!==Number(s.currentPlanRevision)||!positive(r.occurrence_revision)
        ||r.recipient_person_id!==s.recipientPersonId||r.recipient_audience!==s.recipientAudience||r.direction!==s.direction
        ||!ids(r.about_person_ids)||!sameIds(r.about_person_ids,s.aboutPersonIds)||!ids(r.assignment_ids)||r.assignment_ids.some(id=>s.currentAssignmentIds.includes(id))||!instant(r.database_now))return null;
      observations.push(r.database_now);
      return Object.freeze({tenantId:s.tenantId,occurrenceId:s.occurrenceId,sourceOutboxId:r.outbox_id,planId:r.plan_id,planRevision:r.plan_revision,
        occurrenceRevision:r.occurrence_revision,recipientPersonId:s.recipientPersonId,recipientAudience:s.recipientAudience,direction:s.direction,
        aboutPersonIds:Object.freeze([...s.aboutPersonIds]),assignmentIds:Object.freeze([...r.assignment_ids])});
    };
    const prior = await resolvePrior(); if(!prior)return unknown("prior_notice_missing_or_ambiguous");
    const keyDigest=canonicalDigest(prior);
    const producer={async requireCurrentProducer(actual:PublicationTx,key:Readonly<PriorPublicationNoticeKey>){
      if(canonicalDigest(key)!==keyDigest)throw new PublicationUnavailable();await requireCurrent(actual,key);
    }};
    const recipient=async()=>{
      const r=structuredClone(await readRecipient(tx,s));
      if(!r||r.tenantId!==s.tenantId||r.occurrenceId!==s.occurrenceId||r.recipientPersonId!==s.recipientPersonId||r.recipientAudience!==s.recipientAudience
        ||r.direction!==s.direction||!ids(r.aboutPersonIds)||!sameIds(r.aboutPersonIds,s.aboutPersonIds)
        ||![r.contactRevision,r.consentRevision,r.recipientAuthorityRevision].every(positive)||!instant(r.observedAt)||!instant(r.validUntil))return null;
      observations.push(r.observedAt);
      return {tenantId:r.tenantId,occurrenceId:r.occurrenceId,recipientPersonId:r.recipientPersonId,recipientAudience:r.recipientAudience,direction:r.direction,
        aboutPersonIds:[...r.aboutPersonIds],contactRevision:r.contactRevision,consentRevision:r.consentRevision,recipientAuthorityRevision:r.recipientAuthorityRevision,
        observedAt:r.observedAt,validUntil:r.validUntil};
    };
    const frames=async()=>{
      const rows=structuredClone(await tx.query<Row>(PERSISTED_PUBLICATION_PROMISES_SQL,[s.tenantId,s.occurrenceId,[...prior.assignmentIds,...s.currentAssignmentIds],[prior.planId,s.currentPlanId]]));
      if(rows.length!==prior.assignmentIds.length+s.currentAssignmentIds.length)return null;
      const before:PersistedPublicationPromise[]=[],after:PersistedPublicationPromise[]=[],seen=new Set<string>();
      for(const row of rows){
        const p=normalizedPromise(row.promise);if(!p||seen.has(p.assignmentId))return null;seen.add(p.assignmentId);
        const current=s.currentAssignmentIds.includes(p.assignmentId),old=prior.assignmentIds.includes(p.assignmentId);
        if((!current&&!old)||p.tenantId!==s.tenantId||p.occurrenceId!==s.occurrenceId||p.direction!==s.direction
          ||p.planId!==(current?s.currentPlanId:prior.planId)||p.planRevision!==(current?s.currentPlanRevision:prior.planRevision)
          ||row.plan_occurrence_revision!==(current?s.currentOccurrenceRevision:prior.occurrenceRevision)||row.context_tenant!==s.tenantId||row.context_actor!==authority.actorId
          ||row.isolation!=="read committed"||row.actor_role!=="seats_app"||row.login_role!=="seats_app"||row.status!=="scheduled"
          ||row.current_occurrence_revision!==s.currentOccurrenceRevision||row.current_plan_revision!==s.currentPlanRevision||!instant(row.database_now)
          ||![row.input_version,row.progress_version,row.validated_input_version,row.validated_progress_version].every(naturalDecimal)
          ||row.active!==current||row.people_active!==current||(current&&(row.timing_revoked_at!==null
            ||row.validated_input_version!==row.input_version||row.validated_progress_version!==row.progress_version)))return null;
        observations.push(row.database_now);(current?after:before).push(p);
      }
      const identity=canonicalDigest(rows.map(({database_now:_clock,...row})=>row).sort((a,b)=>String((a.promise as Row).assignmentId).localeCompare(String((b.promise as Row).assignmentId))));
      return{before,after,identity};
    };
    const first=await frames();if(!first||classifyPersistedPublicationPromises(first.before,first.after,s.aboutPersonIds)===null)return unknown("promise_source_unavailable");
    const currentRecipient=await recipient();if(!currentRecipient)return unknown("recipient_epoch_unreconciled");
    const firstSubmission=await readPriorPublicationSubmission(tx,prior,producer);
    if(firstSubmission.kind!=="known_submission")return unknown("prior_submission_unknown");
    const epochsMatch=(p:Extract<PriorPublicationSubmission,{kind:"known_submission"}>)=>p.contactRevision===currentRecipient.contactRevision
      &&p.consentRevision===currentRecipient.consentRevision&&p.recipientAuthorityRevision===currentRecipient.recipientAuthorityRevision;
    if(!epochsMatch(firstSubmission))return unknown("recipient_epoch_unreconciled");observations.push(firstSubmission.observedAt);
    await requireCurrent(tx,prior);
    const nextPrior=await resolvePrior();if(!nextPrior||canonicalDigest(nextPrior)!==keyDigest)return unknown("source_changed");
    const second=await frames();if(!second||second.identity!==first.identity)return unknown("source_changed");
    const lastSubmission=await readPriorPublicationSubmission(tx,prior,producer),lastRecipient=await recipient();
    if(lastSubmission.kind!=="known_submission"||!lastRecipient||!epochsMatch(lastSubmission)
      ||canonicalDigest(withoutClock(lastSubmission))!==canonicalDigest(withoutClock(firstSubmission))
      ||canonicalDigest(withoutClock(lastRecipient))!==canonicalDigest(withoutClock(currentRecipient)))return unknown("source_changed");
    observations.push(lastSubmission.observedAt);await requireCurrent(tx,prior);
    const final=await frames();if(!final||final.identity!==first.identity)return unknown("source_changed");
    const now=await readCurrentDatabaseClock(tx,observations);
    if(!now||Date.parse(now)>=Math.min(Date.parse(authority.validUntil),Date.parse(currentRecipient.validUntil),Date.parse(lastRecipient.validUntil)))return unknown("expired_observation");
    const change=classifyPersistedPublicationPromises(final.before,final.after,s.aboutPersonIds);
    if(change===null)return unknown("promise_source_unavailable");
    const sourceRevision=canonicalDigest({prior,source:final.identity,submission:withoutClock(lastSubmission),recipient:withoutClock(lastRecipient)});
    return change==="unchanged"?Object.freeze({kind:"unchanged",sourceRevision,observedAt:now}):Object.freeze({kind:"classified",changeClass:change,sourceRevision,observedAt:now,
      priorSubmission:Object.freeze({sourceOutboxId:prior.sourceOutboxId,intentId:lastSubmission.intentId,attemptId:lastSubmission.attemptId,status:lastSubmission.status})});
  };
}
