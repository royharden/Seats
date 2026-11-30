/** Current stored timing DATA for the actual publication transaction. Server
 * selection restricts stored provenance; it is not a policy value or authority
 * grant. Caller retains canonical authority/input/resource locks and permission.
 * No provisioning, extra pool/Tx, numeric default or qualification promotion. */
import { databaseTimestampMicros as micros, observeDatabaseClockBatch } from "../../../../packages/shared/src/database-clock.ts";
import type {PublicationTx} from "../../../../packages/domain/dispatch/src/publication-sql.ts";
import type {PlanWrite} from "../../../../packages/domain/dispatch/src/sunday-publication.ts";
import type {PublicationTimingPolicy, ReadPublicationTimingPolicy} from "../../../../packages/domain/dispatch/src/assignment-timing.ts";
import {recordedMatrixDigest, planningConfigRevision, type RecordedMatrixSource} from "../../../../packages/domain/dispatch/src/recorded-matrix-source.ts";
import {canonicalDigest} from "../../../../packages/shared/src/digest.ts";
import {currentDatabaseQuery,databaseClockHistoryFailed} from "./current-database-clock.ts";
const APPLY=Reflect.apply;

export interface QualifiedPublicationTimingPolicySelection {
  readonly tenantId: string;
  readonly occurrenceId: string;
  readonly policyRevision: string;
  readonly sourceRef: string;
  readonly authorityRef: string;
  readonly qualification: "synthetic-fixture";
  readonly configSourceRevision: string;
  readonly configAuthorityRef: string;
  readonly matrixRevision: string;
  readonly matrixAuthorityRef: string;
}

export const PUBLICATION_TIMING_POLICY_SQL = `/* dispatch:stored-timing-policy */
 SELECT c.tenant_id::text,c.occurrence_id::text,c.source_input_version::text,c.config_revision,c.config_authority_ref,
 c.policy_digest,c.held,c.seed AS context_seed,c.matrix_revision,m.source_authority_ref AS matrix_authority_ref,m.matrix_digest,
 m.venue_place_id,m.venue_place_revision,m.matrix_profile,m.matrix_entries,m.matrix_provenance,
 c.timing_policy_revision,c.timing_policy_source_ref,c.timing_policy_authority_ref,c.timing_policy_qualification,
 c.timing_ready_before_ms::text,c.timing_ready_after_ms::text,c.timing_validity_grace_ms::text,
 c.timing_effective_from::text,c.timing_effective_to::text,
 o.status,o.revision::text AS occurrence_revision,o.input_version::text,o.progress_version::text,o.publication_revision::text,
 s.version::text AS tenant_version,p.plan_id::text,p.plan_revision::text,p.published_by::text,p.proposal_id::text,
 q.tenant_version::text AS proposal_tenant_version,q.input_version::text AS proposal_input_version,
 q.progress_version::text AS proposal_progress_version,q.occurrence_revision::text AS proposal_occurrence_revision,
 q.previous_plan_revision::text,q.policy_revision AS proposal_policy_revision,q.config_revision AS proposal_config_revision,
 q.seed AS proposal_seed,
 current_setting('seats.tenant_id',true) AS context_tenant,current_setting('seats.actor_id',true) AS context_actor,
 current_setting('transaction_isolation') AS isolation,current_user AS actor_role,session_user AS login_role,
 clock_timestamp()::text AS database_now
 FROM public.dispatch_planning_context c
 JOIN public.occurrence o ON o.tenant_id=c.tenant_id AND o.occurrence_id=c.occurrence_id
 JOIN public.tenant_stream s ON s.tenant_id=o.tenant_id
 JOIN public.dispatch_recorded_matrix m ON m.tenant_id=c.tenant_id AND m.matrix_revision=c.matrix_revision
 JOIN public.dispatch_plan p ON p.tenant_id=o.tenant_id AND p.occurrence_id=o.occurrence_id AND p.plan_revision=o.publication_revision
 JOIN public.dispatch_proposal q ON q.tenant_id=p.tenant_id AND q.occurrence_id=p.occurrence_id AND q.proposal_id=p.proposal_id
 WHERE c.tenant_id=$1::uuid AND c.occurrence_id=$2::uuid AND p.proposal_id=$3::uuid`;

// These DATA tables deliberately grant the app SELECT only. Row-locking SELECT
// would require UPDATE privilege. The publication caller must already hold the
// canonical authority/occurrence/input/resource guards, and every privileged
// source/config writer must join them. This reader neither grants nor proves
// those caller/all-writer guarantees; actual composition remains separately
// required. Repeated reads below detect drift but do not replace those guards.

export const PUBLICATION_TIMING_POLICY_CLOCK_SQL = `/* dispatch:timing-policy-final-clock */
 SELECT clock_timestamp()::text AS database_now,current_setting('seats.tenant_id',true) AS context_tenant,
 current_setting('seats.actor_id',true) AS context_actor,current_setting('transaction_isolation') AS isolation,
 current_user AS actor_role,session_user AS login_role`;

type Row = Record<string, unknown>;
const uuid = (v: unknown): v is string => typeof v==="string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const text = (v: unknown): v is string => typeof v==="string" && !!v.trim();
const decimal = (v: unknown, minimum=0n): v is string => typeof v==="string" && /^(0|[1-9][0-9]{0,18})$/.test(v)
  && BigInt(v)>=minimum && BigInt(v)<=9223372036854775807n;
const duration = (v: unknown): number|null => decimal(v) && BigInt(v)<=BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : null;

/** PostgreSQL wall-clock observations can include microseconds. Preserve them
 * for ordering even though the existing normalized timing values are JS dates. */

function context(row: Row, tenantId: string, actorId: string): boolean {
  return row.context_tenant===tenantId && row.context_actor===actorId && row.isolation==="read committed"
    && row.actor_role==="seats_app" && row.login_role==="seats_app";
}

function capturedPlan(plan: PlanWrite) {
  if (!plan || !plan.revisions) { if (process.env.SEATS_ENV === "local") console.warn("local-ride-check policy-79"); return null; }
  const result={tenantId:plan.tenantId,occurrenceId:plan.occurrenceId,actorId:plan.actorId,proposalId:plan.proposalId,
    seed:plan.seed,revisions:{tenant:plan.revisions.tenant,input:plan.revisions.input,progress:plan.revisions.progress,
      occurrence:plan.revisions.occurrence,plan:plan.revisions.plan,policy:plan.revisions.policy,config:plan.revisions.config}};
  return [result.tenantId,result.occurrenceId,result.actorId,result.proposalId].every(uuid)
    && [result.revisions.tenant,result.revisions.input,result.revisions.progress,result.revisions.plan].every(v=>decimal(v))
    && decimal(result.revisions.occurrence,1n) && text(result.revisions.policy) && /^[0-9a-f]{64}$/.test(result.revisions.config)
    && Number.isFinite(result.seed) ? result : null;
}

/** Construction is per actual held publication Tx. Reusing the reader on a new
 * Tx refuses before querying. Methods and qualification inputs are captured now,
 * not after SQL awaits; repeated calls re-read stored rows, never cached policy. */
export function createSqlPublicationTimingPolicy(boundTx: PublicationTx,
  selection: Readonly<QualifiedPublicationTimingPolicySelection>): ReadPublicationTimingPolicy {
  // Safe own-DATA capture before any query property access. Keep the original
  // receiver/method; an ordinary later replacement is not an identity denial.
  let original:PublicationTx["query"];
  try{original=currentDatabaseQuery(boundTx);}catch{return async()=>null;}
  const query=<T extends Row>(sql:string,args?:readonly unknown[]):Promise<T[]> =>
    APPLY(original,boundTx,args===undefined?[sql]:[sql,args]) as Promise<T[]>;
  const chosen=Object.freeze({tenantId:selection?.tenantId,occurrenceId:selection?.occurrenceId,
    policyRevision:selection?.policyRevision,sourceRef:selection?.sourceRef,authorityRef:selection?.authorityRef,
    qualification:selection?.qualification,configSourceRevision:selection?.configSourceRevision,
    configAuthorityRef:selection?.configAuthorityRef,matrixRevision:selection?.matrixRevision,matrixAuthorityRef:selection?.matrixAuthorityRef});
  const selected=uuid(chosen.tenantId) && uuid(chosen.occurrenceId) && chosen.qualification==="synthetic-fixture"
    && [chosen.policyRevision,chosen.sourceRef,chosen.authorityRef,chosen.configSourceRevision,
      chosen.configAuthorityRef,chosen.matrixRevision,chosen.matrixAuthorityRef].every(text);
  let previousClock: bigint|undefined;
  return async (actualTx, submitted): Promise<PublicationTimingPolicy|null> => {
    const plan=capturedPlan(submitted);
    if (!selected || actualTx!==boundTx || databaseClockHistoryFailed(boundTx) || !plan || plan.tenantId!==chosen.tenantId || plan.occurrenceId!==chosen.occurrenceId) { if (process.env.SEATS_ENV === "local") console.warn("local-ride-check policy-110"); return null; }
    const args=Object.freeze([plan.tenantId,plan.occurrenceId,plan.proposalId]);
    const read=async()=>{
      const rows=structuredClone(await query<Row>(PUBLICATION_TIMING_POLICY_SQL,args));
      if(rows.length!==1){observeDatabaseClockBatch(boundTx,[]);return [];}
      return observeDatabaseClockBatch(boundTx,rows.map(row=>row.database_now))?rows:[];
    };
    const check=(row:Row|undefined): PublicationTimingPolicy|null => {
      if (!row || !context(row,plan.tenantId,plan.actorId) || row.tenant_id!==plan.tenantId || row.occurrence_id!==plan.occurrenceId
        || row.status!=="scheduled" || row.held!==false || !uuid(row.plan_id) || row.proposal_id!==plan.proposalId || row.published_by!==plan.actorId
        // Canonical writePublication advances tenant and plan before these DATA
        // reads; proposal/PlanWrite retain the predecessor versions.
        || !decimal(row.tenant_version,1n) || BigInt(row.tenant_version)!==BigInt(plan.revisions.tenant)+1n
        || row.proposal_tenant_version!==plan.revisions.tenant
        || row.input_version!==plan.revisions.input || row.proposal_input_version!==plan.revisions.input
        || row.progress_version!==plan.revisions.progress || row.proposal_progress_version!==plan.revisions.progress
        || row.occurrence_revision!==plan.revisions.occurrence || row.proposal_occurrence_revision!==plan.revisions.occurrence
        || row.previous_plan_revision!==plan.revisions.plan || !decimal(row.plan_revision,1n) || row.publication_revision!==row.plan_revision
        || BigInt(row.plan_revision)!==BigInt(plan.revisions.plan)+1n || !decimal(row.source_input_version)
        || BigInt(row.source_input_version)>BigInt(plan.revisions.input) || row.proposal_seed!==plan.seed || row.context_seed!==plan.seed
        || row.policy_digest!==plan.revisions.policy || row.proposal_policy_revision!==plan.revisions.policy
        || row.config_revision!==chosen.configSourceRevision || row.config_authority_ref!==chosen.configAuthorityRef
        || row.matrix_revision!==chosen.matrixRevision || row.matrix_authority_ref!==chosen.matrixAuthorityRef
        || row.timing_policy_revision!==chosen.policyRevision || row.timing_policy_source_ref!==chosen.sourceRef
        || row.timing_policy_authority_ref!==chosen.authorityRef || row.timing_policy_qualification!==chosen.qualification
        || row.matrix_provenance!=="synthetic_external_estimate" || !Array.isArray(row.matrix_entries) || row.matrix_entries.length===0) { if (process.env.SEATS_ENV === "local") console.warn("local-ride-check policy-135"); return null; }
      const before=duration(row.timing_ready_before_ms),after=duration(row.timing_ready_after_ms),grace=duration(row.timing_validity_grace_ms);
      const from=micros(row.timing_effective_from),to=micros(row.timing_effective_to),now=micros(row.database_now);
      if (before===null || after===null || grace===null || !Number.isSafeInteger(before+after) || before+after<=0
        || from===null || to===null || now===null || from>=to || now<from || now>=to) { if (process.env.SEATS_ENV === "local") console.warn("local-ride-check policy-139"); return null; }
      try {
        const matrix:RecordedMatrixSource={matrixRevision:chosen.matrixRevision,venuePlaceId:row.venue_place_id as string,
          venuePlaceRevision:row.venue_place_revision as number,matrixProfile:row.matrix_profile as string,
          matrixEntries:row.matrix_entries as RecordedMatrixSource["matrixEntries"],matrixProvenance:row.matrix_provenance};
        const digest=recordedMatrixDigest(matrix),effective=planningConfigRevision(chosen.configSourceRevision,matrix);
        if (digest!==row.matrix_digest || effective!==plan.revisions.config || effective!==row.proposal_config_revision
          || matrix.matrixEntries.some(cell=>{const generated=micros(cell.result.generated_at),expires=micros(cell.result.freshness_expires_at);
            return generated===null || expires===null || generated>=expires || generated>now || now>=expires;})) { if (process.env.SEATS_ENV === "local") console.warn("local-ride-check policy-147"); return null; }
      } catch { { if (process.env.SEATS_ENV === "local") console.warn("local-ride-check policy-148"); return null; } }
      return {revision:chosen.policyRevision,sourceRef:chosen.sourceRef,qualification:"synthetic-fixture",
        readyWindowBeforeMs:before,readyWindowAfterMs:after,graceAfterFinalPromisedLegMs:grace,
        effectiveFrom:row.timing_effective_from as string,effectiveTo:row.timing_effective_to as string};
    };
    const first=await read(),policy=first.length===1 ? check(first[0]) : null;
    if (!policy) { if (process.env.SEATS_ENV === "local") console.warn("local-ride-check policy-154"); return null; }
    const second=await read(),fresh=second.length===1 ? check(second[0]) : null;
    const identity=(row:Row)=>{const{database_now:_clock,...data}=row;return canonicalDigest(data);};
    if (!fresh || identity(first[0]!)!==identity(second[0]!) || canonicalDigest(policy)!==canonicalDigest(fresh)) { if (process.env.SEATS_ENV === "local") console.warn("local-ride-check policy-157"); return null; }
    const firstClock=micros(first[0]!.database_now),secondClock=micros(second[0]!.database_now);
    if (firstClock===null || secondClock===null || secondClock<firstClock || (previousClock!==undefined && firstClock<previousClock)) { if (process.env.SEATS_ENV === "local") console.warn("local-ride-check policy-159"); return null; }
    const times=await query<Row>(PUBLICATION_TIMING_POLICY_CLOCK_SQL),clock=times[0];
    if (times.length!==1 || !clock){observeDatabaseClockBatch(boundTx,[]);{ if (process.env.SEATS_ENV === "local") console.warn("local-ride-check policy-161"); return null; }}
    // Every actual observation belongs to this original Tx even when the same
    // row's context is invalid. Do not let context short-circuit sticky history.
    const clockValid=observeDatabaseClockBatch(boundTx,[clock.database_now]);
    if (!clockValid || !context(clock,plan.tenantId,plan.actorId)) { if (process.env.SEATS_ENV === "local") console.warn("local-ride-check policy-165"); return null; }
    const now=micros(clock.database_now),start=micros(policy.effectiveFrom),end=micros(policy.effectiveTo);
    const observations=[micros(first[0]!.database_now),micros(second[0]!.database_now),previousClock];
    if (now===null || start===null || end===null || now<start || now>=end
      || observations.some(value=>value!==undefined && (value===null || value>now))) { if (process.env.SEATS_ENV === "local") console.warn("local-ride-check policy-169"); return null; }
    // The current clock also governs every matrix cell, not only its earlier row observation.
    const entries=second[0]!.matrix_entries as RecordedMatrixSource["matrixEntries"];
    if (entries.some(cell=>{const expires=micros(cell.result.freshness_expires_at);return expires===null || now>=expires;})) { if (process.env.SEATS_ENV === "local") console.warn("local-ride-check policy-172"); return null; }
    previousClock=now;
    return Object.freeze({...fresh});
  };
}
