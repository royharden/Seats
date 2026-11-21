import {databaseTimestampMicros as micros,observeDatabaseClockBatch} from "../../../../packages/shared/src/database-clock.ts";
import type { StoredFixtureTimingOptions } from "../../../../packages/domain/supply/src/stored-fixture-ports.ts";
import { recordedMatrixDigest, planningConfigRevision } from "../../../../packages/domain/dispatch/src/recorded-matrix-source.ts";
import type { RecordedMatrixSource } from "../../../../packages/domain/dispatch/src/recorded-matrix-source.ts";
import type { PublicationTx } from "../../../../packages/domain/dispatch/src/publication-sql.ts";
import { recheckCurrentPurpose, type CurrentPurposeGrant } from "../../../../packages/domain/auth/src/current-purpose.ts";
import { validNormalizedTiming, type NormalizedAssignmentTiming } from "../../../../packages/domain/dispatch/src/assignment-timing.ts";
import { canonicalDigest } from "../../../../packages/shared/src/digest.ts";
import { POLICY_V2, policyDigest } from "../../../../packages/policy/src/version.ts";
import type { PolicyContent } from "../../../../packages/policy/src/types.ts";
import { observeLocalSyntheticSource } from "../../../../packages/db/src/local-synthetic-runtime.ts";
import { STORED_PLANNING_WRITER_IDENTITY_SQL, STORED_PLANNING_WRITER_AUTHORITY_SQL,
  STORED_PLANNING_WRITER_OCCURRENCE_SQL, STORED_PLANNING_WRITER_INPUT_SQL,
  type StoredPlanningWriterQualification } from "./stored-planning-writer.ts";

/** Server-selected persisted source identity, not an authority grant. Foundation
 * supplies actual provisioned references after its target/source reconciliation.
 * The timing reader still binds tenant/occurrence/revisions/driver/vehicle/leg,
 * source epochs and exact matrix/configuration to CURRENT same-Tx SQL rows.
 * Policy acceptance/current purpose remain separate mandatory observations.
 */
export type QualifiedFixtureSource = Pick<StoredFixtureTimingOptions, "fixtureRef" | "authorityRef" | "sourceRevision">;

/** Bind the actual canonical exports, never caller-supplied digest functions or
 * a guessed matrix identity. This opens no transaction and chooses no defaults.
 */
export function createCanonicalStoredSourceOptions(selection: Readonly<QualifiedFixtureSource>): Readonly<StoredFixtureTimingOptions> {
  if (!selection || typeof selection.fixtureRef !== "string" || !selection.fixtureRef.trim()
    || typeof selection.authorityRef !== "string" || !selection.authorityRef.trim()
    || !Number.isSafeInteger(selection.sourceRevision) || selection.sourceRevision < 1) {
    throw new Error("Explicit provisioned source identity required.");
  }
  return Object.freeze({ fixtureRef: selection.fixtureRef, authorityRef: selection.authorityRef,
    sourceRevision: selection.sourceRevision,
    matrixIdentity: Object.freeze({ recordedMatrixDigest, planningConfigRevision }) });
}

/** Accepted contact policy content is separate from POLICY_V2, timing ready
 * windows and validity grace. No duration is selected by this module. Roy's Oct9
 * three-hour working default and its provisional launch label are both retained;
 * a synthetic test may explicitly accept that value without accepting live policy.
 */
export interface ContactExpiryPolicyContent {
  readonly policy_id: "seats.assignment-contact";
  readonly version: number;
  readonly post_last_promised_leg_ms: number;
}
/** References from the actually accepted contact policy, never contact values.
 * This is configuration DATA. The contact reader still has to prove the actual
 * current designated super-leader/contact and its own driver/subject grant. */
export interface MinorLeaderContactDesignation {
  readonly subjectPersonId: string;
  readonly contactOwnerPersonId: string;
  readonly contactId: string;
}
export interface DesignatedContactExpiryPolicyContent extends ContactExpiryPolicyContent {
  readonly content_version: "minor-leader-designations-v1";
  readonly minor_leader_designations: readonly Readonly<MinorLeaderContactDesignation>[];
}
export type AcceptedContactExpiryPolicyContent = ContactExpiryPolicyContent | DesignatedContactExpiryPolicyContent;
export interface StoredContactPolicyAcceptance {
  readonly digest: string;
  readonly version: number;
  readonly acceptedBy: string;
  readonly acceptedAt: string;
  readonly authorityRef: string;
}
export interface QualifiedProducerConfigurationSelection extends QualifiedFixtureSource {
  readonly tenantId: string;
  readonly occurrenceId: string;
  readonly configurationRevision: string;
  readonly configSourceRevision: string;
  readonly configAuthorityRef: string;
  readonly matrixRevision: string;
  readonly matrixAuthorityRef: string;
  readonly qualification: "synthetic-fixture" | "accepted-configuration";
  readonly contactPolicy: StoredContactPolicyAcceptance;
}
export interface ProducerConfigurationScope {
  readonly tenantId: string;
  readonly occurrenceId: string;
  readonly actorId: string;
  readonly occurrenceRevision: string;
  readonly inputVersion: string;
  readonly policyRevision: string;
  readonly configRevision: string;
}
declare const storedProducerConfiguration: unique symbol;
export interface StoredProducerConfiguration {
  readonly [storedProducerConfiguration]: true;
  readonly configurationRevision: string;
  readonly contactPolicyDigest: string;
  readonly contactPolicyVersion: number;
  readonly contactWindowMs: number;
  /** null: legacy content genuinely has no designation facts. [] is possible
   * only when that exact explicit list was actually accepted. Neither is access. */
  readonly minorLeaderDesignations: readonly Readonly<MinorLeaderContactDesignation>[] | null;
  readonly effectiveFrom: string;
  readonly effectiveTo: string;
  readonly observedAt: string;
  readonly validUntil: string;
}
type Row=Record<string,unknown>;
const hasText=(v:unknown):v is string=>typeof v==="string" && !!v.trim();
const isUuid=(v:unknown):v is string=>typeof v==="string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const isDigest=(v:unknown):v is string=>typeof v==="string" && /^[0-9a-f]{64}$/.test(v);
const safeInt=(v:unknown,min=0):v is number=>typeof v==="number" && Number.isSafeInteger(v) && v>=min;
const decimal=(v:unknown,min=0n):v is string=>typeof v==="string" && /^(0|[1-9][0-9]*)$/.test(v)
  && BigInt(v)>=min && BigInt(v)<=2147483647n;
const iso=(v:unknown):v is string=>typeof v==="string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v)
  && Number.isFinite(Date.parse(v)) && new Date(v).toISOString()===v;
function contactContent(v:unknown,p:StoredContactPolicyAcceptance):AcceptedContactExpiryPolicyContent|null {
  if(!v || typeof v!=="object" || Array.isArray(v))return null;
  const r=v as Row;
  const keys=Object.keys(r).sort().join(",");
  if(!["policy_id,post_last_promised_leg_ms,version",
    "content_version,minor_leader_designations,policy_id,post_last_promised_leg_ms,version"].includes(keys)
    || r.policy_id!=="seats.assignment-contact" || !safeInt(r.version,1) || r.version!==p.version
    || !safeInt(r.post_last_promised_leg_ms,1) || canonicalDigest(r)!==p.digest)return null;
  if("content_version" in r){
    if(r.content_version!=="minor-leader-designations-v1" || !Array.isArray(r.minor_leader_designations))return null;
    const subjects=new Set<string>();
    for(const item of r.minor_leader_designations){
      if(!item || typeof item!=="object" || Array.isArray(item))return null;
      const d=item as Row;
      if(Object.keys(d).sort().join(",")!=="contactId,contactOwnerPersonId,subjectPersonId"
        || ![d.subjectPersonId,d.contactOwnerPersonId,d.contactId].every(isUuid)
        || d.subjectPersonId===d.contactOwnerPersonId || subjects.has(d.subjectPersonId as string))return null;
      subjects.add(d.subjectPersonId as string);
    }
  }
  return r as unknown as AcceptedContactExpiryPolicyContent;
}
function designations(c:AcceptedContactExpiryPolicyContent):readonly Readonly<MinorLeaderContactDesignation>[]|null {
  return "content_version" in c?c.minor_leader_designations:null;
}
/** Tenant/owner referential qualification only; no phone, consent, age, current
 * super-leader or contact entitlement is asserted by this data projection. */
export const STORED_PRODUCER_DESIGNATION_BINDINGS_SQL=`/* dispatch:producer-designation-bindings */
 SELECT d."subjectPersonId"::text AS subject_person_id,d."contactOwnerPersonId"::text AS contact_owner_person_id,
 d."contactId"::text AS contact_id
 FROM pg_catalog.jsonb_to_recordset($2::jsonb) AS d("subjectPersonId" uuid,"contactOwnerPersonId" uuid,"contactId" uuid)
 JOIN public.people_profile s ON s.tenant_id=$1::uuid AND s.person_id=d."subjectPersonId"
 JOIN public.membership m ON m.tenant_id=s.tenant_id AND m.person_id=d."contactOwnerPersonId"
 JOIN public.contact_point c ON c.tenant_id=s.tenant_id AND c.person_id=m.person_id AND c.contact_id=d."contactId"
 ORDER BY d."subjectPersonId"`;
function exactDesignationBindings(rows:readonly Row[],expected:readonly Readonly<MinorLeaderContactDesignation>[]):boolean {
  if(rows.length!==expected.length)return false;
  const ordered=[...expected].sort((a,b)=>a.subjectPersonId.localeCompare(b.subjectPersonId));
  return rows.every((r,i)=>Object.keys(r).sort().join(",")==="contact_id,contact_owner_person_id,subject_person_id"
    && r.subject_person_id===ordered[i]!.subjectPersonId && r.contact_owner_person_id===ordered[i]!.contactOwnerPersonId
    && r.contact_id===ordered[i]!.contactId);
}
export function validProducerConfigurationSelection(s:QualifiedProducerConfigurationSelection):boolean {
  return !!s && [s.tenantId,s.occurrenceId,s.contactPolicy?.acceptedBy].every(isUuid)
    && [s.fixtureRef,s.authorityRef,s.configurationRevision,s.configSourceRevision,s.configAuthorityRef,
      s.matrixRevision,s.matrixAuthorityRef,s.contactPolicy?.authorityRef].every(hasText)
    && safeInt(s.sourceRevision,1) && s.sourceRevision<=2147483647
    && ["synthetic-fixture","accepted-configuration"].includes(s.qualification)
    && isDigest(s.contactPolicy?.digest) && safeInt(s.contactPolicy?.version,1) && s.contactPolicy.version<=2147483647
    && iso(s.contactPolicy?.acceptedAt);
}
function validScope(s:ProducerConfigurationScope):boolean {
  return !!s && [s.tenantId,s.occurrenceId,s.actorId].every(isUuid) && decimal(s.occurrenceRevision,1n)
    && decimal(s.inputVersion) && s.policyRevision===policyDigest(POLICY_V2) && isDigest(s.configRevision);
}
const utc=(v:string)=>`to_char(${v} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
export const STORED_PRODUCER_CONFIGURATION_SQL=`/* dispatch:stored-producer-configuration */
 SELECT k.*,k.tenant_id::text,k.occurrence_id::text,k.source_input_version::text,
 k.effective_from::text,k.effective_to::text,c.source_input_version::text AS actual_source_input_version,
 c.config_revision AS actual_config_revision,c.config_authority_ref AS actual_config_authority_ref,c.policy_digest,c.held,
 o.revision::text AS occurrence_revision,o.input_version::text,o.status,
 a.policy_content AS contact_content,a.accepted_by::text AS contact_accepted_by,
 ${utc('a.accepted_at')} AS contact_accepted_at,a.acceptance_authority_ref AS contact_acceptance_authority_ref,
 (date_trunc('milliseconds',a.accepted_at)=a.accepted_at) AS exact_contact_acceptance,
 pa.policy_content AS planning_policy_content,pa.accepted_by::text AS planning_accepted_by,pa.accepted_at::text AS planning_accepted_at,
 pa.acceptance_authority_ref AS planning_acceptance_authority_ref,
 m.matrix_revision AS actual_matrix_revision,m.source_authority_ref AS matrix_authority_ref,m.matrix_digest,
 m.venue_place_id,m.venue_place_revision,m.matrix_profile,m.matrix_entries,m.matrix_provenance,
 current_setting('seats.tenant_id',true) AS context_tenant,current_setting('seats.actor_id',true) AS context_actor,
 current_setting('transaction_isolation') AS isolation,current_user::text AS actor_role,session_user::text AS login_role,
 clock_timestamp()::text AS database_now
 FROM public.dispatch_publication_producer_configuration k
 JOIN public.dispatch_planning_context c ON c.tenant_id=k.tenant_id AND c.occurrence_id=k.occurrence_id
 JOIN public.occurrence o ON o.tenant_id=c.tenant_id AND o.occurrence_id=c.occurrence_id
 JOIN public.dispatch_recorded_matrix m ON m.tenant_id=c.tenant_id AND m.matrix_revision=c.matrix_revision
 JOIN public.dispatch_policy_acceptance a ON a.tenant_id=k.tenant_id AND a.policy_digest=k.contact_policy_digest
 JOIN public.dispatch_policy_acceptance pa ON pa.tenant_id=c.tenant_id AND pa.policy_digest=c.policy_digest
 WHERE k.tenant_id=$1::uuid AND k.occurrence_id=$2::uuid AND k.configuration_revision=$3`;
export const STORED_PRODUCER_CONFIGURATION_CLOCK_SQL=`/* dispatch:producer-configuration-clock */
 SELECT clock_timestamp()::text AS database_now,current_setting('seats.tenant_id',true) AS context_tenant,
 current_setting('seats.actor_id',true) AS context_actor,current_setting('transaction_isolation') AS isolation,
 current_user::text AS actor_role,session_user::text AS login_role`;
interface IssuedConfiguration {scope:ProducerConfigurationScope;selection:QualifiedProducerConfigurationSelection;matrixDigest:string}
const issuedConfigurations=new WeakMap<object,IssuedConfiguration>();
function identity(r:Row):string {const{database_now:_clock,...data}=r;return canonicalDigest(data);}
function appContext(r:Row,s:ProducerConfigurationScope):boolean {
  return r.context_tenant===s.tenantId && r.context_actor===s.actorId && r.isolation==="read committed"
    && r.actor_role==="seats_app" && r.login_role==="seats_app";
}
/** Per original Tx. Explicit publish-plan OR calendar-read grants qualify DATA.
 * A calendar reader must separately enforce actual own-driver assignment/person,
 * contact grant/source/expiry and no-store restrictions. No HTTP config route or
 * contact permission follows from this helper. The canonical same-module grant must recheck
 * original purpose/Tx/scope before/after every awaited source step. The caller
 * retains canonical authority/occurrence/input/resource all-writer locks.
 * These SELECT-only data sources deliberately use no FOR SHARE/UPDATE workaround.
 */
export function createSqlStoredProducerConfiguration(boundTx:PublicationTx,
  selection:Readonly<QualifiedProducerConfigurationSelection>,options:{readonly localSyntheticContext?:unknown}={}) {
  const originalQuery=boundTx.query,query=originalQuery.bind(boundTx),chosen=structuredClone(selection),local=options.localSyntheticContext;
  let previousClock:bigint|undefined;
  return async(actualTx:PublicationTx,submitted:Readonly<ProducerConfigurationScope>,grant:Readonly<CurrentPurposeGrant>):Promise<Readonly<StoredProducerConfiguration>|null>=>{
    const scope=Object.freeze({...submitted});
    if(actualTx!==boundTx || boundTx.query!==originalQuery || !validProducerConfigurationSelection(chosen) || !validScope(scope) || chosen.tenantId!==scope.tenantId
      || chosen.occurrenceId!==scope.occurrenceId || !grant || grant.principalId!==scope.actorId
      || grant.tenantId!==scope.tenantId || grant.occurrenceId!==scope.occurrenceId
      || (grant.purpose!=="publish-plan" && grant.purpose!=="calendar-read"))return null;
    const unavailable=Symbol("current publication purpose unavailable");
    const purpose=Object.freeze({tenantId:scope.tenantId,occurrenceId:scope.occurrenceId,purpose:grant.purpose});
    const guard=async()=>{
      if(boundTx.query!==originalQuery || !await recheckCurrentPurpose(boundTx,grant,purpose) || boundTx.query!==originalQuery)throw unavailable;
    };
    try {
    const seals:{observedAt:string;validFrom:string;validUntil:string}[]=[];
    const qualify=async()=>{
      if(chosen.qualification==="accepted-configuration")return true;
      await guard();
      const seal=await observeLocalSyntheticSource(local,{query:async(sql)=>({rows:await query(sql)})},chosen);
      await guard();
      if(!seal)return false;seals.push(seal);return true;
    };
    await guard();if(!await qualify())return null;
    const read=async()=>{await guard();const rows=structuredClone(await query<Row>(STORED_PRODUCER_CONFIGURATION_SQL,
      [scope.tenantId,scope.occurrenceId,chosen.configurationRevision]));await guard();return rows;};
    const check=(r:Row|undefined):{window:number;from:bigint;to:bigint;now:bigint;matrixDigest:string;matrixUntil:bigint;
      designations:readonly Readonly<MinorLeaderContactDesignation>[]|null}|null=>{
      if(!r || !appContext(r,scope) || r.tenant_id!==scope.tenantId || r.occurrence_id!==scope.occurrenceId
        || r.configuration_revision!==chosen.configurationRevision || r.config_revision!==chosen.configSourceRevision
        || r.actual_config_revision!==chosen.configSourceRevision || r.config_authority_ref!==chosen.configAuthorityRef
        || r.actual_config_authority_ref!==chosen.configAuthorityRef || r.fixture_ref!==chosen.fixtureRef
        || r.source_authority_ref!==chosen.authorityRef || r.source_revision!==chosen.sourceRevision || r.qualification!==chosen.qualification
        || r.matrix_revision!==chosen.matrixRevision || r.actual_matrix_revision!==chosen.matrixRevision || r.matrix_authority_ref!==chosen.matrixAuthorityRef
        || !decimal(r.source_input_version,1n) || r.source_input_version!==r.actual_source_input_version
        || BigInt(r.source_input_version)>BigInt(scope.inputVersion) || r.input_version!==scope.inputVersion
        || r.occurrence_revision!==scope.occurrenceRevision || r.status!=="scheduled" || r.held!==false || r.policy_digest!==scope.policyRevision
        || r.contact_policy_id!=="seats.assignment-contact" || r.contact_policy_digest!==chosen.contactPolicy.digest
        || r.contact_policy_version!==chosen.contactPolicy.version || r.contact_accepted_by!==chosen.contactPolicy.acceptedBy
        || r.contact_accepted_at!==chosen.contactPolicy.acceptedAt || r.contact_acceptance_authority_ref!==chosen.contactPolicy.authorityRef
        || r.exact_contact_acceptance!==true || !isUuid(r.planning_accepted_by) || !hasText(r.planning_acceptance_authority_ref))return null;
      const contact=contactContent(r.contact_content,chosen.contactPolicy),from=micros(r.effective_from),to=micros(r.effective_to),now=micros(r.database_now);
      const accepted=micros(chosen.contactPolicy.acceptedAt),planningAccepted=micros(r.planning_accepted_at);
      if(!contact || from===null || to===null || now===null || accepted===null || planningAccepted===null
        || from>=to || now<from || now>=to || accepted>from || planningAccepted>now)return null;
      try{
        if(!r.planning_policy_content || policyDigest(r.planning_policy_content as PolicyContent)!==scope.policyRevision)return null;
        const matrix:RecordedMatrixSource={matrixRevision:chosen.matrixRevision,venuePlaceId:r.venue_place_id as string,
          venuePlaceRevision:r.venue_place_revision as number,matrixProfile:r.matrix_profile as string,
          matrixEntries:r.matrix_entries as RecordedMatrixSource["matrixEntries"],matrixProvenance:r.matrix_provenance as RecordedMatrixSource["matrixProvenance"]};
        if(!Array.isArray(matrix.matrixEntries) || !matrix.matrixEntries.length || matrix.matrixProvenance!==
          (chosen.qualification==="synthetic-fixture"?"synthetic_external_estimate":"provider_record")
          || recordedMatrixDigest(matrix)!==r.matrix_digest || planningConfigRevision(chosen.configSourceRevision,matrix)!==scope.configRevision)return null;
        let matrixUntil=to;
        for(const cell of matrix.matrixEntries){
          const generated=micros(cell?.result?.generated_at),expires=micros(cell?.result?.freshness_expires_at);
          if(generated===null || expires===null || generated>=expires || generated>now || now>=expires
            || cell.result.provider!=="geoapify" || cell.result.persistence_allowed!==true
            || ![cell.result.storage_policy_id,cell.result.product_version,cell.result.attribution].every(hasText))return null;
          if(expires<matrixUntil)matrixUntil=expires;
        }
        return{window:contact.post_last_promised_leg_ms,from,to,now,matrixDigest:r.matrix_digest as string,matrixUntil,designations:designations(contact)};
      }catch{return null;}
    };
    const before=await read(),first=before.length===1?check(before[0]):null;if(!first)return null;
    const qualifyDesignations=async(list:readonly Readonly<MinorLeaderContactDesignation>[]|null)=>{
      if(list===null)return true;
      await guard();const rows=structuredClone(await query<Row>(STORED_PRODUCER_DESIGNATION_BINDINGS_SQL,
        [scope.tenantId,JSON.stringify(list)]));await guard();
      return exactDesignationBindings(rows,list);
    };
    if(!await qualifyDesignations(first.designations))return null;
    if(!await qualify())return null;
    const after=await read(),last=after.length===1?check(after[0]):null;
    if(!last || identity(before[0]!)!==identity(after[0]!) || last.now<first.now || (previousClock!==undefined && first.now<previousClock))return null;
    if(!await qualifyDesignations(last.designations))return null;
    await guard();const clocks=await query<Row>(STORED_PRODUCER_CONFIGURATION_CLOCK_SQL);await guard();
    // Rechecking the real purpose can itself wait. Take a fresh simple DB clock
    // AFTER that work, while its canonical authority mutex remains held.
    const finalClocks=await query<Row>(STORED_PRODUCER_CONFIGURATION_CLOCK_SQL);
    if(boundTx.query!==originalQuery)return null;
    const clock=finalClocks[0],now=micros(clock?.database_now),earlier=micros(clocks[0]?.database_now);
    if(clocks.length!==1 || !clocks[0] || !appContext(clocks[0],scope) || earlier===null
      || finalClocks.length!==1 || !clock || !appContext(clock,scope) || now===null || now<earlier
      || earlier<last.now || now<last.from || now>=last.to || now>=last.matrixUntil
      || seals.some(s=>{const observed=micros(s.observedAt),from=micros(s.validFrom),to=micros(s.validUntil);
        return observed===null || from===null || to===null || observed>now || now<from || now>=to;}))return null;
    const validUntil=Math.min(Number(last.matrixUntil/1000n),...seals.map(s=>Date.parse(s.validUntil)));
    if(!Number.isSafeInteger(validUntil) || BigInt(validUntil)*1000n<=now)return null;
    previousClock=now;
    const result=Object.freeze({configurationRevision:chosen.configurationRevision,contactPolicyDigest:chosen.contactPolicy.digest,
      contactPolicyVersion:chosen.contactPolicy.version,contactWindowMs:last.window,
      minorLeaderDesignations:last.designations===null?null:Object.freeze(last.designations.map(d=>Object.freeze({...d}))),
      effectiveFrom:after[0]!.effective_from as string,
      effectiveTo:after[0]!.effective_to as string,observedAt:clock.database_now as string,validUntil:new Date(validUntil).toISOString()}) as Readonly<StoredProducerConfiguration>;
    issuedConfigurations.set(result,{scope,selection:chosen,matrixDigest:last.matrixDigest});return result;
    } catch(error) {if(error===unavailable)return null;throw error;}
  };
}

/** The caller supplies ALL normalized promised legs for this driver's publication.
 * The caller groups exact persisted assignments by driver and verifies completeness.
 * This helper binds actual timing/source/config bytes and returns DATA for the
 * existing dispatch_contact_grant.expires_at write; it confers no contact access.
 * Current assignment/subject/contact/authority revocation still governs each read.
 */
export function contactGrantExpiresAt(configuration:Readonly<StoredProducerConfiguration>,timings:readonly NormalizedAssignmentTiming[]):string|null {
  const binding=issuedConfigurations.get(configuration);
  if(!binding || !timings.length || new Set(timings.map(t=>t.assignmentId)).size!==timings.length)return null;
  if(timings.some(t=>!validNormalizedTiming(t) || t.sourceRevision!==binding.selection.sourceRevision
    || t.matrixRevision!==binding.selection.matrixRevision || t.matrixDigest!==binding.matrixDigest
    || t.effectiveConfigRevision!==binding.scope.configRevision || t.qualification!==binding.selection.qualification))return null;
  const last=Math.max(...timings.map(t=>Date.parse(t.promisedLegEndAt))),expires=last+configuration.contactWindowMs;
  return Number.isSafeInteger(expires) && expires>last && Number.isFinite(new Date(expires).getTime())
    && expires>Date.parse(configuration.observedAt)?new Date(expires).toISOString():null;
}

export interface StoredProducerConfigurationProvisioningInput {
  readonly selection: QualifiedProducerConfigurationSelection;
  readonly actorId: string;
  readonly occurrenceRevision: number;
  readonly inputVersion: number;
  readonly policyRevision: string;
  readonly effectiveConfigRevision: string;
  readonly effectiveFrom: string;
  readonly effectiveTo: string;
}
export const STORED_PRODUCER_CONFIGURATION_PROVISION_CONTEXT_SQL=`/* dispatch:producer-config-provision-context */
 SELECT c.tenant_id::text,c.occurrence_id::text,c.source_input_version,c.config_revision,c.config_authority_ref,c.policy_digest,
 (c.xmin::text=(txid_current()%4294967296)::text) AS context_written_in_this_transaction,
 m.matrix_revision,m.source_authority_ref,m.matrix_digest,m.venue_place_id,m.venue_place_revision,m.matrix_profile,m.matrix_entries,m.matrix_provenance
 FROM public.dispatch_planning_context c JOIN public.dispatch_recorded_matrix m ON m.tenant_id=c.tenant_id AND m.matrix_revision=c.matrix_revision
 WHERE c.tenant_id=$1::uuid AND c.occurrence_id=$2::uuid FOR UPDATE OF c`;
export const STORED_PRODUCER_CONFIGURATION_PROVISION_POLICY_SQL=`/* dispatch:producer-config-existing-acceptance */
 SELECT tenant_id::text,policy_digest,policy_content,accepted_by::text,acceptance_authority_ref,
 ${utc('accepted_at')} AS accepted_at,(date_trunc('milliseconds',accepted_at)=accepted_at) AS exact_milliseconds
 FROM public.dispatch_policy_acceptance WHERE tenant_id=$1::uuid AND policy_digest=ANY($2::text[])`;
export const STORED_PRODUCER_CONFIGURATION_INSERT_SQL=`/* dispatch:producer-config-insert-only */
 INSERT INTO public.dispatch_publication_producer_configuration(tenant_id,occurrence_id,configuration_revision,config_revision,
 config_authority_ref,source_input_version,fixture_ref,source_authority_ref,source_revision,qualification,matrix_revision,
 contact_policy_digest,contact_policy_id,contact_policy_version,effective_from,effective_to)
 VALUES($1::uuid,$2::uuid,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'seats.assignment-contact',$13,$14::timestamptz,$15::timestamptz)
 ON CONFLICT DO NOTHING RETURNING configuration_revision`;
/** Owner-only continuation of provisionStoredPlanningContext INSIDE the same Tx.
 * Uses its exact target/role/backend/transaction qualification and canonical lock
 * order; creates no acceptance, context, epoch, pool, transaction or permissions.
 * Any refusal throws: the caller MUST roll back its WHOLE transaction. It is not
 * safe to catch and commit the preceding planning writer's changes.
 */
export async function provisionStoredProducerConfiguration(tx:PublicationTx,qualification:Readonly<StoredPlanningWriterQualification>,
  submitted:Readonly<StoredProducerConfigurationProvisioningInput>):Promise<void> {
  const query=tx.query.bind(tx),q=structuredClone(qualification),p=structuredClone(submitted),s=p.selection;
  const fail=():never=>{throw new Error("Stored producer configuration unavailable; owning transaction must roll back.");};
  if(!validProducerConfigurationSelection(s) || !q || ![q.operationAuthorityRef,q.loginRole,q.database,q.serverAddress].every(hasText)
    || ["seats_app","seats_worker","seats_publication_worker"].includes(q.loginRole)
    || ![q.databaseOid,q.systemIdentifier,q.transactionId].every(v=>typeof v==="string" && /^[1-9][0-9]*$/.test(v))
    || !safeInt(q.serverPort,1) || q.serverPort>65535 || !safeInt(q.backendPid,1) || !isUuid(p.actorId)
    || !safeInt(p.occurrenceRevision,1) || p.occurrenceRevision>2147483647 || !safeInt(p.inputVersion,1) || p.inputVersion>2147483647
    || p.policyRevision!==policyDigest(POLICY_V2) || !isDigest(p.effectiveConfigRevision) || !iso(p.effectiveFrom) || !iso(p.effectiveTo)
    || Date.parse(p.effectiveFrom)>=Date.parse(p.effectiveTo) || Date.parse(s.contactPolicy.acceptedAt)>Date.parse(p.effectiveFrom))fail();
  let previous:bigint|undefined;
  const observe=async()=>{
    const rows=structuredClone(await query<Row>(STORED_PLANNING_WRITER_IDENTITY_SQL)),r=rows[0];
    if(rows.length!==1 || !r || r.database!==q.database || r.database_oid!==q.databaseOid || r.system_identifier!==q.systemIdentifier
      || r.server_address!==q.serverAddress || r.server_port!==q.serverPort || r.backend_pid!==q.backendPid || r.transaction_id!==q.transactionId
      || r.login_role!==q.loginRole || r.actor_role!==q.loginRole || r.superuser!==true || r.can_login!==true
      || r.isolation!=="read committed" || r.read_only!=="off" || r.context_tenant!==s.tenantId || r.context_actor!==p.actorId
      || r.policy_select!==true || r.context_write!==true || micros(r.database_now)===null)fail();
    const now=micros(r!.database_now)!;
    if(!observeDatabaseClockBatch(tx,[r!.database_now]) || (previous!==undefined&&now<previous) || now<micros(p.effectiveFrom)! || now>=micros(p.effectiveTo)!)fail();previous=now;
  };
  await observe();await query(STORED_PLANNING_WRITER_AUTHORITY_SQL);
  const key=[s.tenantId,s.occurrenceId],rows=structuredClone(await query<Row>(STORED_PLANNING_WRITER_OCCURRENCE_SQL,key)),o=rows[0];
  if(rows.length!==1 || !o || o.tenant_id!==s.tenantId || o.occurrence_id!==s.occurrenceId || o.revision!==p.occurrenceRevision
    || o.input_version!==p.inputVersion || o.status!=="scheduled" || !["sunday","one_off"].includes(String(o.kind)))fail();
  await query(STORED_PLANNING_WRITER_INPUT_SQL,key);await observe();
  const contexts=structuredClone(await query<Row>(STORED_PRODUCER_CONFIGURATION_PROVISION_CONTEXT_SQL,key)),c=contexts[0];
  if(contexts.length!==1 || !c || c.tenant_id!==s.tenantId || c.occurrence_id!==s.occurrenceId || c.context_written_in_this_transaction!==true
    || c.source_input_version!==p.inputVersion || c.config_revision!==s.configSourceRevision || c.config_authority_ref!==s.configAuthorityRef
    || c.policy_digest!==p.policyRevision || c.matrix_revision!==s.matrixRevision || c.source_authority_ref!==s.matrixAuthorityRef
    || c.matrix_provenance!==(s.qualification==="synthetic-fixture"?"synthetic_external_estimate":"provider_record"))fail();
  const matrix:RecordedMatrixSource={matrixRevision:s.matrixRevision,venuePlaceId:c!.venue_place_id as string,venuePlaceRevision:c!.venue_place_revision as number,
    matrixProfile:c!.matrix_profile as string,matrixEntries:c!.matrix_entries as RecordedMatrixSource["matrixEntries"],matrixProvenance:c!.matrix_provenance as RecordedMatrixSource["matrixProvenance"]};
  if(recordedMatrixDigest(matrix)!==c!.matrix_digest || planningConfigRevision(s.configSourceRevision,matrix)!==p.effectiveConfigRevision)fail();
  const policies=structuredClone(await query<Row>(STORED_PRODUCER_CONFIGURATION_PROVISION_POLICY_SQL,[s.tenantId,[p.policyRevision,s.contactPolicy.digest]]));
  const accepted=policies.filter(r=>r.policy_digest===s.contactPolicy.digest),planning=policies.filter(r=>r.policy_digest===p.policyRevision),a=accepted[0],pa=planning[0];
  if(policies.length!==2 || accepted.length!==1 || planning.length!==1 || !a || !pa || a.tenant_id!==s.tenantId || pa.tenant_id!==s.tenantId
    || !contactContent(a.policy_content,s.contactPolicy) || a.accepted_by!==s.contactPolicy.acceptedBy || a.accepted_at!==s.contactPolicy.acceptedAt
    || a.acceptance_authority_ref!==s.contactPolicy.authorityRef || a.exact_milliseconds!==true
    || !pa.policy_content || policyDigest(pa.policy_content as PolicyContent)!==p.policyRevision || !isUuid(pa.accepted_by) || !hasText(pa.acceptance_authority_ref)
    || !iso(pa.accepted_at) || (previous===undefined || micros(pa.accepted_at)!>previous))fail();
  const content=contactContent(a!.policy_content,s.contactPolicy);if(!content)fail();
  const list=designations(content!);
  if(list!==null){
    await observe();const bindings=structuredClone(await query<Row>(STORED_PRODUCER_DESIGNATION_BINDINGS_SQL,[s.tenantId,JSON.stringify(list)]));
    await observe();if(!exactDesignationBindings(bindings,list))fail();
  }
  await observe();
  const inserted=await query<Row>(STORED_PRODUCER_CONFIGURATION_INSERT_SQL,[...key,s.configurationRevision,s.configSourceRevision,s.configAuthorityRef,
    p.inputVersion,s.fixtureRef,s.authorityRef,s.sourceRevision,s.qualification,s.matrixRevision,s.contactPolicy.digest,s.contactPolicy.version,p.effectiveFrom,p.effectiveTo]);
  if(inserted.length!==1 || inserted[0]?.configuration_revision!==s.configurationRevision)fail();
  await observe();
}
