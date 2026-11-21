/** Privileged SQL13/SQL18 context + immutable matrix provisioning only.
 * The caller owns BEGIN/COMMIT/ROLLBACK, the original connection and its concrete
 * operation authorization. Never mount this in the member/public pool. A packet
 * restricts the operation; labels do not grant privilege. Every failure escapes
 * and requires the caller to roll back the WHOLE transaction, even after writes.
 * This does not create policy acceptance, source timing facts, roles or grants.
 * In particular it does not provision supply_fixture_timing_fact, whose physical
 * driver/vehicle/household/source/resource guards remain a separate operation.
 */
import {databaseTimestampMicros as matrixInstant,observeDatabaseClockBatch} from "../../../../packages/shared/src/database-clock.ts";
import type {PublicationTx} from "../../../../packages/domain/dispatch/src/publication-sql.ts";
import {recordedMatrixDigest, planningConfigRevision, type RecordedMatrixSource} from "../../../../packages/domain/dispatch/src/recorded-matrix-source.ts";
import {POLICY_V2, policyDigest} from "../../../../packages/policy/src/version.ts";
import type {PolicyContent} from "../../../../packages/policy/src/types.ts";

/** Exact identity observed by the caller INSIDE its already-owned transaction.
 * A transaction ID from a different/autocommit query will fail the first check.
 * The current supported boundary is an existing superuser owner LOGIN, matching
 * the privileged cluster-identity probe; no owner name or privilege is defaulted.
 * An owner without this existing privilege must use a separately reviewed path,
 * rather than broadening ACLs or substituting a caller qualification boolean.
 */
export interface StoredPlanningWriterQualification {
  readonly operationAuthorityRef: string;
  readonly loginRole: string;
  readonly database: string;
  readonly databaseOid: string;
  readonly systemIdentifier: string;
  readonly serverAddress: string;
  readonly serverPort: number;
  readonly backendPid: number;
  readonly transactionId: string;
}
export interface ExistingPlanningPolicyAcceptance {
  readonly digest: string;
  readonly acceptedBy: string;
  readonly acceptedAt: string;
  readonly authorityRef: string;
}
export interface ExplicitStoredTimingPolicy {
  readonly revision: string;
  readonly sourceRef: string;
  readonly authorityRef: string;
  // The installed reader currently supports only this DATA profile. A future
  // accepted-configuration provider needs independent authority/source review.
  readonly qualification: "synthetic-fixture";
  readonly readyBeforeMs: number;
  readonly readyAfterMs: number;
  readonly validityGraceMs: number;
  readonly effectiveFrom: string;
  readonly effectiveTo: string;
}
export interface ExpectedStoredPlanningContext {
  readonly sourceInputVersion: number;
  readonly configRevision: string;
  readonly configAuthorityRef: string;
  readonly policyDigest: string;
  readonly matrixRevision: string;
  readonly matrixDigest: string;
  readonly effectiveConfigRevision: string;
  readonly timingPolicyRevision: string | null;
}
export interface StoredPlanningProvisioningInput {
  readonly tenantId: string;
  readonly occurrenceId: string;
  readonly actorId: string;
  readonly expectedOccurrenceRevision: number;
  readonly expectedInputVersion: number;
  readonly expectedContext: ExpectedStoredPlanningContext | null;
  /** Explicit caused source epoch, exactly expected aggregate input + 1.
   * Ordinary demand/supply writers must not call this to repin geometry. */
  readonly sourceInputVersion: number;
  readonly configRevision: string;
  readonly configAuthorityRef: string;
  readonly policy: ExistingPlanningPolicyAcceptance;
  readonly held: boolean;
  readonly eventPublishBefore: string | null;
  readonly detourThresholdMinutes: number;
  readonly maxPartiesPerRoute: number;
  readonly enumerationBudget: number;
  readonly computeBudgetMs: number;
  readonly seed: number;
  readonly matrix: RecordedMatrixSource & {readonly sourceAuthorityRef: string; readonly digest: string};
  readonly effectiveConfigRevision: string;
  readonly timing: ExplicitStoredTimingPolicy;
}
export interface StoredPlanningProvisioningResult {
  readonly tenantId: string;
  readonly occurrenceId: string;
  readonly inputVersion: number;
  readonly sourceInputVersion: number;
  readonly configRevision: string;
  readonly matrixRevision: string;
  readonly matrixDigest: string;
  readonly effectiveConfigRevision: string;
  readonly timingPolicyRevision: string;
}
export class StoredPlanningProvisioningError extends Error {
  constructor() { super("Stored planning provisioning unavailable; owning transaction must roll back."); this.name="StoredPlanningProvisioningError"; }
}
function fail(): never { throw new StoredPlanningProvisioningError(); }
type Row=Record<string,unknown>;
const text=(v:unknown):v is string=>typeof v==="string" && !!v.trim();
const uuid=(v:unknown):v is string=>typeof v==="string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const digest=(v:unknown):v is string=>typeof v==="string" && /^[0-9a-f]{64}$/.test(v);
const positiveDecimal=(v:unknown):v is string=>typeof v==="string" && /^[1-9][0-9]*$/.test(v);
const integer=(v:unknown,min=0):v is number=>Number.isSafeInteger(v) && Number(v)>=min;
const epoch=(v:unknown,min=0):v is number=>integer(v,min) && v<=2147483647;
// Require explicit canonical millisecond UTC values; never silently truncate
// PostgreSQL microseconds while comparing caller acceptance/timing identities.
const instant=(v:unknown):v is string=>typeof v==="string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v)
  && Number.isFinite(Date.parse(v)) && new Date(v).toISOString()===v;
const finite=(v:unknown):v is number=>typeof v==="number" && Number.isFinite(v);

/** Accept only JSON data, including metadata the domain digest preserves.
 * Refuse lossy values before structuredClone can discard symbol/accessor data
 * or JSON.stringify can omit undefined, stringify Dates or fill array holes. */
function jsonData(value:unknown,ancestors=new Set<object>()):void {
  if (value===null || typeof value==="string" || typeof value==="boolean") return;
  if (typeof value==="number") { if (!Number.isFinite(value) || Object.is(value,-0)) fail(); return; }
  if (typeof value!=="object" || ancestors.has(value)) fail();
  const array=Array.isArray(value),prototype=Object.getPrototypeOf(value);
  if (array ? prototype!==Array.prototype : prototype!==Object.prototype && prototype!==null) fail();
  ancestors.add(value);
  const descriptors=Object.getOwnPropertyDescriptors(value);
  if (Object.getOwnPropertySymbols(value).length!==0) fail();
  if (array && Object.keys(descriptors).length!==value.length+1) fail();
  for (const name of Object.keys(descriptors)) {
    if (array && name==="length") continue;
    const property=descriptors[name]!;
    if (!property.enumerable || !("value" in property)
      || (array && (!/^(0|[1-9][0-9]*)$/.test(name) || Number(name)>=value.length))) fail();
    jsonData(property.value,ancestors);
  }
  ancestors.delete(value);
}

export const STORED_PLANNING_WRITER_IDENTITY_SQL=`/* dispatch:provision-identity */
 SELECT current_database()::text AS database,d.oid::text AS database_oid,
 (SELECT system_identifier::text FROM pg_catalog.pg_control_system()) AS system_identifier,
 inet_server_addr()::text AS server_address,inet_server_port() AS server_port,
 pg_backend_pid() AS backend_pid,txid_current()::text AS transaction_id,
 session_user::text AS login_role,current_user::text AS actor_role,r.rolsuper AS superuser,r.rolcanlogin AS can_login,
 current_setting('transaction_isolation') AS isolation,current_setting('transaction_read_only') AS read_only,
 current_setting('seats.tenant_id',true) AS context_tenant,current_setting('seats.actor_id',true) AS context_actor,
 has_table_privilege(current_user,'public.dispatch_policy_acceptance','SELECT') AS policy_select,
 has_table_privilege(current_user,'public.dispatch_recorded_matrix','SELECT,INSERT') AS matrix_write,
 has_table_privilege(current_user,'public.dispatch_planning_context','SELECT,INSERT,UPDATE') AS context_write,
 has_table_privilege(current_user,'public.occurrence','SELECT,UPDATE') AS occurrence_write,
 to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS database_now
 FROM pg_catalog.pg_database d JOIN pg_catalog.pg_roles r ON r.rolname=session_user WHERE d.datname=current_database()`;
// This is the EXISTING global authority key, deliberately before occurrence
// and occurrence-input guards. No new advisory namespace or session is created.
export const STORED_PLANNING_WRITER_AUTHORITY_SQL=`/* dispatch:provision-authority */
 SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('seats-current-authority-v1',0))`;
export const STORED_PLANNING_WRITER_OCCURRENCE_SQL=`/* dispatch:provision-occurrence */
 SELECT tenant_id::text,occurrence_id::text,revision,input_version,status,kind
 FROM public.occurrence WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid FOR UPDATE`;
export const STORED_PLANNING_WRITER_INPUT_SQL=`/* dispatch:provision-input */
 SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('seats:occ-input:'||$1||':'||$2,0))`;
export const STORED_PLANNING_WRITER_POLICY_SQL=`/* dispatch:provision-existing-policy */
 SELECT tenant_id::text,policy_digest,policy_content,accepted_by::text,acceptance_authority_ref,
 to_char(accepted_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS accepted_at,
 (date_trunc('milliseconds',accepted_at)=accepted_at) AS exact_milliseconds
 FROM public.dispatch_policy_acceptance WHERE tenant_id=$1::uuid AND policy_digest=$2 FOR SHARE`;
export const STORED_PLANNING_WRITER_CONTEXT_SQL=`/* dispatch:provision-current-context */
 SELECT c.source_input_version,c.config_revision,c.config_authority_ref,c.policy_digest,c.matrix_revision,c.timing_policy_revision,
 m.matrix_digest,m.source_authority_ref,m.venue_place_id,m.venue_place_revision,m.matrix_profile,m.matrix_entries,m.matrix_provenance
 FROM public.dispatch_planning_context c JOIN public.dispatch_recorded_matrix m
 ON m.tenant_id=c.tenant_id AND m.matrix_revision=c.matrix_revision
 WHERE c.tenant_id=$1::uuid AND c.occurrence_id=$2::uuid FOR UPDATE OF c FOR SHARE OF m`;
export const STORED_PLANNING_WRITER_MATRIX_SQL=`/* dispatch:provision-new-matrix */
 INSERT INTO public.dispatch_recorded_matrix(tenant_id,matrix_revision,matrix_digest,source_authority_ref,
 venue_place_id,venue_place_revision,matrix_profile,matrix_entries,matrix_provenance)
 VALUES($1::uuid,$2,$3,$4,$5,$6,$7,$8::jsonb,$9)
 ON CONFLICT(tenant_id,matrix_revision) DO NOTHING RETURNING matrix_revision`;
const columns=`source_input_version,config_revision,config_authority_ref,policy_digest,held,event_publish_before,matrix_revision,
 detour_threshold_minutes,max_parties_per_route,enumeration_budget,compute_budget_ms,seed,
 timing_policy_revision,timing_policy_source_ref,timing_policy_authority_ref,timing_policy_qualification,
 timing_ready_before_ms,timing_ready_after_ms,timing_validity_grace_ms,timing_effective_from,timing_effective_to`;
const values=`$3,$4,$5,$6,$7,$8::timestamptz,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19::bigint,$20::bigint,$21::bigint,$22::timestamptz,$23::timestamptz`;
export const STORED_PLANNING_WRITER_INSERT_SQL=`/* dispatch:provision-insert-context */
 INSERT INTO public.dispatch_planning_context(tenant_id,occurrence_id,${columns}) VALUES($1::uuid,$2::uuid,${values})
 ON CONFLICT(tenant_id,occurrence_id) DO NOTHING RETURNING occurrence_id::text`;
export const STORED_PLANNING_WRITER_UPDATE_SQL=`/* dispatch:provision-cas-context */
 UPDATE public.dispatch_planning_context SET (${columns})=(${values})
 WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid AND source_input_version=$24 AND config_revision=$25
 AND config_authority_ref=$26 AND policy_digest=$27 AND matrix_revision=$28
 AND timing_policy_revision IS NOT DISTINCT FROM $29 RETURNING occurrence_id::text`;
export const STORED_PLANNING_WRITER_ADVANCE_SQL=`/* dispatch:provision-advance-input */
 UPDATE public.occurrence SET input_version=input_version+1 WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid
 AND revision=$3 AND input_version=$4 AND status='scheduled' RETURNING input_version`;

function validate(q:StoredPlanningWriterQualification,p:StoredPlanningProvisioningInput):string {
  if (!q || !p || ![q.operationAuthorityRef,q.loginRole,q.database,q.serverAddress].every(text)
    || ["seats_app","seats_worker","seats_publication_worker"].includes(q.loginRole)
    || ![q.databaseOid,q.systemIdentifier,q.transactionId].every(positiveDecimal)
    || !integer(q.backendPid,1) || !integer(q.serverPort,1) || q.serverPort>65535
    || ![p.tenantId,p.occurrenceId,p.actorId].every(uuid) || !epoch(p.expectedOccurrenceRevision,1)
    || !epoch(p.expectedInputVersion) || p.expectedInputVersion===2147483647
    || !epoch(p.sourceInputVersion,1) || p.sourceInputVersion!==p.expectedInputVersion+1
    || ![p.configRevision,p.configAuthorityRef].every(text) || typeof p.held!=="boolean"
    || (p.eventPublishBefore!==null && !instant(p.eventPublishBefore))
    || !finite(p.detourThresholdMinutes) || p.detourThresholdMinutes<=0 || !epoch(p.maxPartiesPerRoute,1)
    || !epoch(p.enumerationBudget) || !finite(p.computeBudgetMs) || p.computeBudgetMs<0 || !finite(p.seed)
    || !p.policy || !digest(p.policy.digest) || p.policy.digest!==policyDigest(POLICY_V2)
    || !uuid(p.policy.acceptedBy) || !instant(p.policy.acceptedAt) || !text(p.policy.authorityRef)
    || !p.matrix || !text(p.matrix.sourceAuthorityRef) || !digest(p.matrix.digest) || p.matrix.matrixEntries?.length===0
    || p.matrix.matrixProvenance!=="synthetic_external_estimate" || !digest(p.effectiveConfigRevision)
    || !p.timing || ![p.timing.revision,p.timing.sourceRef,p.timing.authorityRef].every(text)
    || p.timing.qualification!=="synthetic-fixture"
    || ![p.timing.readyBeforeMs,p.timing.readyAfterMs,p.timing.validityGraceMs].every(v=>integer(v))
    || !integer(p.timing.readyBeforeMs+p.timing.readyAfterMs,1)
    || !instant(p.timing.effectiveFrom) || !instant(p.timing.effectiveTo)
    || Date.parse(p.timing.effectiveFrom)>=Date.parse(p.timing.effectiveTo)) fail();
  if (recordedMatrixDigest(p.matrix)!==p.matrix.digest || planningConfigRevision(p.configRevision,p.matrix)!==p.effectiveConfigRevision) fail();
  for (const cell of p.matrix.matrixEntries) {
    const generated=matrixInstant(cell.result.generated_at),expires=matrixInstant(cell.result.freshness_expires_at);
    if (!integer(cell.result.coordinate_revision) || generated===null || expires===null || generated>=expires) fail();
  }
  // Capture the only INSERT JSON once, then validate the actual reader input.
  // Neither successful cloning nor a digest of JS values proves JSON identity.
  const matrixEntriesJson=JSON.stringify(p.matrix.matrixEntries);
  if (typeof matrixEntriesJson!=="string") fail();
  const stored:RecordedMatrixSource={...p.matrix,matrixEntries:JSON.parse(matrixEntriesJson) as RecordedMatrixSource["matrixEntries"]};
  if (recordedMatrixDigest(stored)!==p.matrix.digest || planningConfigRevision(p.configRevision,stored)!==p.effectiveConfigRevision) fail();
  const old=p.expectedContext;
  if (old!==null && (!old || !epoch(old.sourceInputVersion) || old.sourceInputVersion>p.expectedInputVersion
    || ![old.configRevision,old.configAuthorityRef,old.matrixRevision].every(text)
    || ![old.policyDigest,old.matrixDigest,old.effectiveConfigRevision].every(digest)
    || (old.timingPolicyRevision!==null && !text(old.timingPolicyRevision))
    || old.configRevision===p.configRevision || old.matrixRevision===p.matrix.matrixRevision)) fail();
  return matrixEntriesJson;
}

/** No pool/credential retained; original query and all nested input bytes are
 * captured synchronously before the first await. Result is NOT a commit receipt.
 */
export async function provisionStoredPlanningContext(tx:PublicationTx,qualification:Readonly<StoredPlanningWriterQualification>,
  input:Readonly<StoredPlanningProvisioningInput>):Promise<Readonly<StoredPlanningProvisioningResult>> {
  const query=tx.query.bind(tx);
  jsonData(input?.matrix);
  const q=structuredClone(qualification),p=structuredClone(input);
  jsonData(p?.matrix);
  const matrixEntriesJson=validate(q,p);
  const matrixTimes=p.matrix.matrixEntries.map(cell=>({generated:matrixInstant(cell.result.generated_at)!,expires:matrixInstant(cell.result.freshness_expires_at)!}));
  const key=Object.freeze([p.tenantId,p.occurrenceId]);
  let previousNow:bigint|undefined;
  const observe=async()=>{
    const rows=structuredClone(await query<Row>(STORED_PLANNING_WRITER_IDENTITY_SQL)),r=rows[0];
    if (rows.length!==1 || !r || r.database!==q.database || r.database_oid!==q.databaseOid || r.system_identifier!==q.systemIdentifier
      || r.server_address!==q.serverAddress || r.server_port!==q.serverPort || r.backend_pid!==q.backendPid || r.transaction_id!==q.transactionId
      || r.login_role!==q.loginRole || r.actor_role!==q.loginRole || r.superuser!==true || r.can_login!==true
      || r.isolation!=="read committed" || r.read_only!=="off" || r.context_tenant!==p.tenantId || r.context_actor!==p.actorId
      || r.policy_select!==true || r.matrix_write!==true || r.context_write!==true || r.occurrence_write!==true) fail();
    if(!observeDatabaseClockBatch(tx,[r.database_now]))fail();
    const now=matrixInstant(r.database_now);
    if (now===null) fail();
    if ((previousNow!==undefined && now<previousNow) || now<matrixInstant(p.policy.acceptedAt)!
      || now<matrixInstant(p.timing.effectiveFrom)! || now>=matrixInstant(p.timing.effectiveTo)!
      || matrixTimes.some(cell=>cell.generated>now || cell.expires<=now)) fail();
    previousNow=now;
  };
  await observe();
  await query(STORED_PLANNING_WRITER_AUTHORITY_SQL);
  const occurrences=structuredClone(await query<Row>(STORED_PLANNING_WRITER_OCCURRENCE_SQL,key)),occurrence=occurrences[0];
  if (occurrences.length!==1 || !occurrence || occurrence.tenant_id!==p.tenantId || occurrence.occurrence_id!==p.occurrenceId
    || occurrence.revision!==p.expectedOccurrenceRevision || occurrence.input_version!==p.expectedInputVersion || occurrence.status!=="scheduled"
    || !["sunday","one_off"].includes(String(occurrence.kind)) || (occurrence.kind==="one_off" && p.eventPublishBefore===null)) fail();
  await query(STORED_PLANNING_WRITER_INPUT_SQL,key);
  await observe();
  const policies=structuredClone(await query<Row>(STORED_PLANNING_WRITER_POLICY_SQL,[p.tenantId,p.policy.digest])),accepted=policies[0];
  if (policies.length!==1 || !accepted || accepted.tenant_id!==p.tenantId || accepted.policy_digest!==p.policy.digest
    || !accepted.policy_content || policyDigest(accepted.policy_content as PolicyContent)!==p.policy.digest
    || accepted.accepted_by!==p.policy.acceptedBy || accepted.accepted_at!==p.policy.acceptedAt || accepted.exact_milliseconds!==true
    || accepted.acceptance_authority_ref!==p.policy.authorityRef) fail();
  const contexts=structuredClone(await query<Row>(STORED_PLANNING_WRITER_CONTEXT_SQL,key)),current=contexts[0],old=p.expectedContext;
  if (old===null) { if (contexts.length!==0) fail(); }
  else {
    if (contexts.length!==1 || !current || current.source_input_version!==old.sourceInputVersion || current.config_revision!==old.configRevision
      || current.config_authority_ref!==old.configAuthorityRef || current.policy_digest!==old.policyDigest || current.matrix_revision!==old.matrixRevision
      || current.matrix_digest!==old.matrixDigest || current.timing_policy_revision!==old.timingPolicyRevision || !text(current.source_authority_ref)) fail();
    const matrix:RecordedMatrixSource={matrixRevision:old.matrixRevision,venuePlaceId:current.venue_place_id as string,
      venuePlaceRevision:current.venue_place_revision as number,matrixProfile:current.matrix_profile as string,
      matrixEntries:current.matrix_entries as RecordedMatrixSource["matrixEntries"],matrixProvenance:current.matrix_provenance as RecordedMatrixSource["matrixProvenance"]};
    if (recordedMatrixDigest(matrix)!==old.matrixDigest || planningConfigRevision(old.configRevision,matrix)!==old.effectiveConfigRevision) fail();
  }
  // All qualification/acceptance/current epoch checks precede the first write.
  await observe();
  const matrix=await query<Row>(STORED_PLANNING_WRITER_MATRIX_SQL,[p.tenantId,p.matrix.matrixRevision,p.matrix.digest,p.matrix.sourceAuthorityRef,
    p.matrix.venuePlaceId,p.matrix.venuePlaceRevision,p.matrix.matrixProfile,matrixEntriesJson,p.matrix.matrixProvenance]);
  if (matrix.length!==1 || matrix[0]?.matrix_revision!==p.matrix.matrixRevision) fail();
  await observe();
  const params:unknown[]=[...key,p.sourceInputVersion,p.configRevision,p.configAuthorityRef,p.policy.digest,p.held,p.eventPublishBefore,p.matrix.matrixRevision,
    p.detourThresholdMinutes,p.maxPartiesPerRoute,p.enumerationBudget,p.computeBudgetMs,p.seed,
    p.timing.revision,p.timing.sourceRef,p.timing.authorityRef,p.timing.qualification,
    String(p.timing.readyBeforeMs),String(p.timing.readyAfterMs),String(p.timing.validityGraceMs),p.timing.effectiveFrom,p.timing.effectiveTo];
  if (old) params.push(old.sourceInputVersion,old.configRevision,old.configAuthorityRef,old.policyDigest,old.matrixRevision,old.timingPolicyRevision);
  const changed=await query<Row>(old ? STORED_PLANNING_WRITER_UPDATE_SQL : STORED_PLANNING_WRITER_INSERT_SQL,params);
  if (changed.length!==1 || changed[0]?.occurrence_id!==p.occurrenceId) fail();
  await observe();
  const advanced=await query<Row>(STORED_PLANNING_WRITER_ADVANCE_SQL,[...key,p.expectedOccurrenceRevision,p.expectedInputVersion]);
  if (advanced.length!==1 || advanced[0]?.input_version!==p.sourceInputVersion) fail();
  await observe();
  return Object.freeze({tenantId:p.tenantId,occurrenceId:p.occurrenceId,inputVersion:p.sourceInputVersion,sourceInputVersion:p.sourceInputVersion,
    configRevision:p.configRevision,matrixRevision:p.matrix.matrixRevision,matrixDigest:p.matrix.digest,effectiveConfigRevision:p.effectiveConfigRevision,
    timingPolicyRevision:p.timing.revision});
}
