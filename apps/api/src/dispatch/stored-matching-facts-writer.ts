/** Privileged, source-only SQL23 provisioning. The caller owns the ORIGINAL
 * explicit READ COMMITTED transaction and its separately accepted operation.
 * Never mount on a member/worker pool. No pool, BEGIN, callback permission,
 * synthetic-runtime seal, provider call or commit receipt is manufactured here.
 * Every failure requires WHOLE-transaction rollback, including after writes.
 * The independent packet digest restricts bytes; JSON is never an authority seal.
 * Only explicit synthetic nonstanding facts are implemented. Actual source
 * acceptance, owner transaction creation and application-runtime attestation are
 * named Foundation/root integrations, not implied by this helper's existence.
 */
import { readMatchingEventEdition } from "./one-off-matching-edition.ts";
import type { PublicationTx } from "../../../../packages/domain/dispatch/src/publication-sql.ts";
import { canonicalDigest } from "../../../../packages/shared/src/digest.ts";
import { bookedPickupDigest, parseCurrentRequestOperationData, parseQualifiedPickupPlaceData,
  type BookedPickupData, type BookedPickupPlaceEnvelope } from "../../../../packages/domain/demand/src/selected-request-data.ts";
import { recordedMatrixDigest, planningConfigRevision, type RecordedMatrixSource } from "../../../../packages/domain/dispatch/src/recorded-matrix-source.ts";
import { createStoredFixtureTimingDataParser } from "../../../../packages/domain/supply/src/stored-fixture-ports.ts";

export interface MatchingWriterTransactionIdentity {
  operationAuthorityRef: string;
  loginRole: string; database: string; databaseOid: string; systemIdentifier: string;
  serverAddress: string; serverPort: number; backendPid: number; transactionId: string;
  /** Pin supplied by the separately authorized operation, not derived from a
   * submitted packet inside this function. This value is NOT a permission token. */
  acceptedPacketDigest: string;
}
export interface MatchingSubjectRevision {
  personId: string; profileRevision: number; membershipRevision: string | null;
  householdId: string | null; householdRevision: number | null;
}
export interface MatchingDriverTiming {
  factId: string; sourceRef: string; driver: MatchingSubjectRevision;
  vehicleId: string; vehicleRevision: number; setupUpdatedAt: string;
  leg: "outbound" | "return"; startPoint: string; earliestLeave: string;
  originPlaceId: string; originPlaceRevision: number;
  destinationPlaceId: string; destinationPlaceRevision: number;
  departureAt: string; reservationFrom: string; reservationTo: string;
  approachMinutes: number; returnMinutes: number; bufferMinutes: number;
  generatedAt: string; freshnessExpiresAt: string; provenanceRef: string;
}
export interface MatchingSourcePacket {
  schema: "seats.matching-source-packet.v1" | "seats.one-off-matching-source-packet.v1";
  eventPreviewDigest?: string;
  tenantId: string; occurrenceId: string; actorId: string;
  expectedOccurrenceRevision: number; expectedInputVersion: number;
  source: { fixtureRef: string; authorityRef: string; revision: number;
    qualification: "synthetic-fixture"; provenance: "synthetic_fixture"; provenanceRef: string;
    acceptedBy: string; acceptedAt: string; acceptanceAuthorityRef: string;
    effectiveFrom: string; effectiveTo: string };
  context: { sourceInputVersion: number; configRevision: string; configAuthorityRef: string;
    matrixRevision: string; matrixDigest: string; matrixAuthorityRef: string;
    effectiveConfigRevision: string; policyDigest: string };
  request: { requestId: string; version: number; requestedBy: string; pickupSnapshotId: string;
    snapshotDigest: string; party: readonly MatchingSubjectRevision[] };
  operation: { sourceRef: string; speakerFlag: boolean; standingReviewValidUntil: null;
    replaces: { sourceRef: string; revision: string } | null };
  place: { sourceRef: string; placeId: string; placeRevision: number; precision: "exact" | "approximate";
    confirmedAt: string; providerResult: BookedPickupPlaceEnvelope;
    productVersion: string; storagePolicyId: string; coordinateRevision: number;
    replaces: { sourceRef: string; revision: string } | null };
  timings: readonly MatchingDriverTiming[];
}
export interface StoredMatchingFactsResult {
  tenantId: string; occurrenceId: string; inputVersion: number; packetDigest: string;
  snapshotDigest: string; requestId: string; requestVersion: number;
  operation: { sourceRef: string; revision: string; qualification: "synthetic-fixture" };
  place: { sourceRef: string; revision: string; qualification: "synthetic-fixture";
    productVersion: string; storagePolicyId: string; coordinateRevision: number };
  timingFactIds: readonly string[];
}
export class StoredMatchingFactsUnavailable extends Error {
  constructor() { super("Stored matching source unavailable; owning transaction must roll back."); this.name = "StoredMatchingFactsUnavailable"; }
}
function fail(): never { throw new StoredMatchingFactsUnavailable(); }
type Row = Record<string, unknown>;
const text = (v: unknown): v is string => typeof v === "string" && !!v.trim();
const uuid = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const digest = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
const decimal = (v: unknown): v is string => typeof v === "string" && /^[1-9]\d*$/.test(v);
const epoch = (v: unknown, min = 0): v is number => Number.isSafeInteger(v) && Number(v) >= min && Number(v) <= 2147483647;
const instant = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v)
  && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
const duration = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const utc = (v: string) => `to_char(${v} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
const subjectValid = (v: MatchingSubjectRevision) => !!v && uuid(v.personId) && epoch(v.profileRevision, 1)
  && (v.membershipRevision === null || decimal(v.membershipRevision))
  && (v.householdId === null ? v.householdRevision === null : uuid(v.householdId) && epoch(v.householdRevision));
const replacementValid = (v: MatchingSourcePacket["operation"]["replaces"]) => v === null || (!!v && text(v.sourceRef) && decimal(v.revision));

export const MATCHING_WRITER_IDENTITY_SQL = `/* matching23:identity */
 SELECT current_database()::text AS database,d.oid::text AS database_oid,
 (SELECT system_identifier::text FROM pg_catalog.pg_control_system()) AS system_identifier,
 inet_server_addr()::text AS server_address,inet_server_port() AS server_port,
 pg_backend_pid() AS backend_pid,txid_current()::text AS transaction_id,
 session_user::text AS login_role,current_user::text AS actor_role,r.rolsuper AS superuser,r.rolcanlogin AS can_login,
 current_setting('transaction_isolation') AS isolation,current_setting('transaction_read_only') AS read_only,
 current_setting('seats.tenant_id',true) AS context_tenant,current_setting('seats.actor_id',true) AS context_actor,
 ${utc("clock_timestamp()")} AS database_now
 FROM pg_catalog.pg_database d JOIN pg_catalog.pg_roles r ON r.rolname=session_user WHERE d.datname=current_database()`;
export const MATCHING_WRITER_AUTHORITY_SQL = `/* matching23:authority */
 SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('seats-current-authority-v1',0))`;
export const MATCHING_WRITER_OCCURRENCE_SQL = `/* matching23:occurrence */
 SELECT tenant_id::text,occurrence_id::text,revision,input_version,status,kind
 FROM public.occurrence WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid FOR UPDATE`;
export const MATCHING_WRITER_INPUT_SQL = `/* matching23:input */
 SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('seats:occ-input:'||$1||':'||$2,0))`;
export const MATCHING_WRITER_REQUEST_SQL = `/* matching23:request */
 SELECT q.tenant_id::text,q.occurrence_id::text,q.request_id::text,q.version,q.occurrence_revision,q.requested_by::text,
 q.pickup_snapshot_id::text,q.confirmation_phase,p.person_id::text,p.address_line,p.source,p.source_revision,
 ARRAY(SELECT rp.person_id::text FROM public.request_person rp WHERE rp.tenant_id=q.tenant_id AND rp.request_id=q.request_id ORDER BY rp.person_id) AS party_ids,
 (SELECT jsonb_agg(to_jsonb(l) ORDER BY l.leg) FROM public.request_leg l WHERE l.tenant_id=q.tenant_id AND l.request_id=q.request_id) AS legs,
 (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.recorded_seq) FROM public.request_answer a WHERE a.tenant_id=q.tenant_id AND a.request_id=q.request_id) AS answers
 FROM public.ride_request q JOIN public.pickup_snapshot p ON p.tenant_id=q.tenant_id AND p.snapshot_id=q.pickup_snapshot_id
 WHERE q.tenant_id=$1::uuid AND q.occurrence_id=$2::uuid AND q.request_id=$3::uuid FOR SHARE OF p`;
export const MATCHING_WRITER_SUBJECTS_SQL = `/* matching23:subjects */
 SELECT p.person_id::text,p.revision AS profile_revision,m.revision::text AS membership_revision,
 h.household_id::text,h.revision AS household_revision
 FROM public.people_profile p JOIN public.tenant t ON t.tenant_id=p.tenant_id
 LEFT JOIN public.membership m ON m.tenant_id=p.tenant_id AND m.person_id=p.person_id AND 'member'=ANY(m.capabilities)
 LEFT JOIN public.household_member hm ON hm.tenant_id=p.tenant_id AND hm.person_id=p.person_id AND hm.left_on IS NULL
   AND hm.joined_on<=(clock_timestamp() AT TIME ZONE t.timezone)::date
 LEFT JOIN public.household h ON h.tenant_id=hm.tenant_id AND h.household_id=hm.household_id
 WHERE p.tenant_id=$1::uuid AND p.person_id=ANY($2::uuid[]) ORDER BY p.person_id`;
export const MATCHING_WRITER_CONTEXT_SQL = `/* matching23:context */
 SELECT c.source_input_version,c.config_revision,c.config_authority_ref,c.policy_digest,c.held,c.matrix_revision,
 mx.matrix_digest,mx.source_authority_ref AS matrix_authority_ref,mx.venue_place_id,mx.venue_place_revision,
 mx.matrix_profile,mx.matrix_entries,mx.matrix_provenance
 FROM public.dispatch_planning_context c JOIN public.dispatch_recorded_matrix mx ON mx.tenant_id=c.tenant_id AND mx.matrix_revision=c.matrix_revision
 WHERE c.tenant_id=$1::uuid AND c.occurrence_id=$2::uuid FOR SHARE OF c,mx`;
function driverSql(event:boolean) {
 const timezone=event?"e.timezone":"t.timezone";
 return `/* matching23:driver */
 SELECT p.person_id::text,p.revision AS profile_revision,m.revision::text AS membership_revision,
 h.household_id::text,h.revision AS household_revision,pv.revision AS vehicle_revision,
 ${utc("s.updated_at")} AS setup_updated_at,(date_trunc('milliseconds',s.updated_at)=s.updated_at) AS setup_exact_milliseconds,
 ($4::timestamptz AT TIME ZONE ${timezone})::date::text AS departure_date,
 to_char($4::timestamptz AT TIME ZONE ${timezone},'HH24:MI:SS') AS departure_local,
 o.local_date::text AS occurrence_date,${timezone}
 FROM public.membership m JOIN public.people_profile p ON p.tenant_id=m.tenant_id AND p.person_id=m.person_id AND p.account_state='claimed'
 JOIN public.tenant t ON t.tenant_id=m.tenant_id
 ${event ? "JOIN public.one_off_event e ON e.tenant_id=m.tenant_id AND e.occurrence_id=$5::uuid AND e.preview_digest=$6" : ""}
 JOIN public.supply_driver_setup s ON s.tenant_id=m.tenant_id AND s.person_id=m.person_id AND s.volunteering='driving'
   AND s.driving_vehicle_id=$3::uuid AND s.license_attested_at IS NOT NULL
 JOIN public.supply_vehicle v ON v.tenant_id=m.tenant_id AND v.vehicle_id=$3::uuid AND v.retired_at IS NULL
 JOIN public.supply_physical_vehicle pv ON pv.vehicle_id=v.vehicle_id AND pv.retired_at IS NULL
 JOIN public.household_member hm ON hm.tenant_id=m.tenant_id AND hm.person_id=m.person_id AND hm.left_on IS NULL
   AND hm.joined_on<=(clock_timestamp() AT TIME ZONE ${timezone})::date
 JOIN public.household h ON h.tenant_id=hm.tenant_id AND h.household_id=hm.household_id AND h.household_id=v.household_id
 JOIN public.occurrence o ON o.tenant_id=m.tenant_id AND o.occurrence_id=$5::uuid
 WHERE m.tenant_id=$1::uuid AND m.person_id=$2::uuid AND 'member'=ANY(m.capabilities)`;
}
export const MATCHING_WRITER_DRIVER_SQL=driverSql(false);
const EVENT_DRIVER_SQL=driverSql(true);
const operationColumns = `tenant_id,request_id,request_version,occurrence_id,pickup_snapshot_id,subject_person_id,
 revision,source_ref,qualification,source_input_version,effective_from,effective_to,speaker_flag,standing_review_valid_until`;
export const MATCHING_WRITER_INSERT_OPERATION_SQL = `/* matching23:insert-operation */
 INSERT INTO public.matching_request_operation_fact(${operationColumns})
 VALUES($1::uuid,$2::uuid,$3,$4::uuid,$5::uuid,$6::uuid,$7::bigint,$8,'synthetic-fixture',$9,$10::timestamptz,$11::timestamptz,$12,NULL)
 RETURNING revision::text`;
export const MATCHING_WRITER_INSERT_PLACE_SQL = `/* matching23:insert-place */
 INSERT INTO public.matching_pickup_place_fact(tenant_id,request_id,request_version,occurrence_id,pickup_snapshot_id,subject_person_id,
 revision,source_ref,qualification,source_input_version,effective_from,effective_to,snapshot_digest,place_id,place_revision,precision,confirmed_at,provider_result)
 VALUES($1::uuid,$2::uuid,$3,$4::uuid,$5::uuid,$6::uuid,$7::bigint,$8,'synthetic-fixture',$9,$10::timestamptz,$11::timestamptz,$12,$13,$14,$15,$16::timestamptz,$17::jsonb)
 RETURNING revision::text`;
export const MATCHING_WRITER_INSERT_SOURCE_SQL = `/* matching23:insert-source */
 INSERT INTO public.matching_source_revision(tenant_id,source_ref,revision,occurrence_id,occurrence_revision,source_input_version,
 qualification,provenance_kind,provenance_ref,packet_digest,operation_authority_ref,accepted_by,accepted_at,acceptance_authority_ref,effective_from,effective_to)
 VALUES($1::uuid,$2,$3::bigint,$4::uuid,$5,$6,'synthetic-fixture','synthetic_fixture',$7,$8,$9,$10::uuid,$11::timestamptz,$12,$13::timestamptz,$14::timestamptz)
 RETURNING revision::text`;
export const MATCHING_WRITER_INSERT_TIMING_SQL = `/* matching23:insert-timing */
 INSERT INTO public.supply_fixture_timing_fact(tenant_id,fact_id,fixture_ref,authority_ref,source_revision,occurrence_id,occurrence_revision,
 source_input_version,config_revision,config_authority_ref,effective_config_revision,matrix_revision,matrix_digest,matrix_source_authority_ref,
 driver_person_id,vehicle_id,vehicle_revision,household_id,household_revision,setup_updated_at,leg,start_point,earliest_leave,
 origin_place_id,origin_place_revision,destination_place_id,destination_place_revision,departure_at,reservation_from,reservation_to,
 approach_minutes,return_minutes,buffer_minutes,provenance_kind,provenance_ref,persistence_allowed,generated_at,freshness_expires_at,
 matching_source_ref,matching_source_revision,matching_packet_digest)
 VALUES($1::uuid,$2::uuid,$3,$4,$5,$6::uuid,$7,$8,$9,$10,$11,$12,$13,$14,$15::uuid,$16::uuid,$17,$18::uuid,$19,$20::timestamptz,
 $21,$22,$23::time,$24,$25,$26,$27,$28::timestamptz,$29::timestamptz,$30::timestamptz,$31,$32,$33,'synthetic_fixture',$34,true,
 $35::timestamptz,$36::timestamptz,$37,$38::bigint,$39) RETURNING fact_id::text`;
export const MATCHING_WRITER_ADVANCE_SQL = `/* matching23:advance */
 UPDATE public.occurrence SET input_version=input_version+1 WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid
 AND revision=$3 AND input_version=$4 AND status='scheduled' RETURNING input_version`;

function validate(q: MatchingWriterTransactionIdentity, p: MatchingSourcePacket): void {
  if (!q || !p || ![q.operationAuthorityRef,q.loginRole,q.database,q.serverAddress].every(text)
    || ["seats_app","seats_worker","seats_publication_worker"].includes(q.loginRole)
    || ![q.databaseOid,q.systemIdentifier,q.transactionId].every(decimal) || !epoch(q.backendPid,1)
    || !epoch(q.serverPort,1) || q.serverPort>65535 || !digest(q.acceptedPacketDigest)
    || (p.schema==="seats.one-off-matching-source-packet.v1" ? !digest(p.eventPreviewDigest) : p.schema!=="seats.matching-source-packet.v1" || Object.hasOwn(p,"eventPreviewDigest")) || ![p.tenantId,p.occurrenceId,p.actorId].every(uuid)
    || !epoch(p.expectedOccurrenceRevision,1) || !epoch(p.expectedInputVersion) || p.expectedInputVersion===2147483647
    || !p.source || p.source.qualification!=="synthetic-fixture" || p.source.provenance!=="synthetic_fixture"
    || ![p.source.fixtureRef,p.source.authorityRef,p.source.provenanceRef,p.source.acceptanceAuthorityRef].every(text)
    || !epoch(p.source.revision,1) || !uuid(p.source.acceptedBy)
    || ![p.source.acceptedAt,p.source.effectiveFrom,p.source.effectiveTo].every(instant)
    || Date.parse(p.source.acceptedAt)>Date.parse(p.source.effectiveFrom) || Date.parse(p.source.effectiveFrom)>=Date.parse(p.source.effectiveTo)
    || !p.context || !epoch(p.context.sourceInputVersion) || p.context.sourceInputVersion>p.expectedInputVersion
    || ![p.context.configRevision,p.context.configAuthorityRef,p.context.matrixRevision,p.context.matrixAuthorityRef].every(text)
    || ![p.context.matrixDigest,p.context.effectiveConfigRevision,p.context.policyDigest].every(digest)
    || !p.request || ![p.request.requestId,p.request.requestedBy,p.request.pickupSnapshotId].every(uuid)
    || !epoch(p.request.version,1) || !digest(p.request.snapshotDigest) || !Array.isArray(p.request.party)
    || !p.request.party.length || !p.request.party.every(subjectValid) || new Set(p.request.party.map(v=>v.personId)).size!==p.request.party.length
    || !p.operation || !text(p.operation.sourceRef) || typeof p.operation.speakerFlag!=="boolean"
    || p.operation.standingReviewValidUntil!==null || !replacementValid(p.operation.replaces)
    || !p.place || ![p.place.sourceRef,p.place.placeId,p.place.productVersion,p.place.storagePolicyId].every(text)
    || !epoch(p.place.placeRevision) || !epoch(p.place.coordinateRevision) || !["exact","approximate"].includes(p.place.precision)
    || !instant(p.place.confirmedAt) || !replacementValid(p.place.replaces)
    || !Array.isArray(p.timings) || !p.timings.length || p.timings.length>128) fail();
  const refs=[p.operation.sourceRef,p.place.sourceRef,...p.timings.map(t=>t.sourceRef)];
  if (new Set(refs).size!==refs.length) fail();
  const keys=new Set<string>(), facts=new Set<string>();
  for (const t of p.timings) {
    if (!t || !uuid(t.factId) || !subjectValid(t.driver) || !t.driver.membershipRevision || !t.driver.householdId
      || !uuid(t.vehicleId) || !epoch(t.vehicleRevision,1) || ![t.sourceRef,t.startPoint,t.originPlaceId,t.destinationPlaceId,t.provenanceRef].every(text)
      || !["outbound","return"].includes(t.leg) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(t.earliestLeave)
      || ![t.originPlaceRevision,t.destinationPlaceRevision].every(v=>epoch(v))
      || ![t.setupUpdatedAt,t.departureAt,t.reservationFrom,t.reservationTo,t.generatedAt,t.freshnessExpiresAt].every(instant)
      || ![t.approachMinutes,t.returnMinutes,t.bufferMinutes].every(duration)
      || Date.parse(t.generatedAt)>=Date.parse(t.freshnessExpiresAt)
      || Date.parse(t.freshnessExpiresAt)<=Date.parse(t.reservationTo)
      || Date.parse(t.freshnessExpiresAt)>Date.parse(p.source.effectiveTo)
      || keys.has(`${t.driver.personId}:${t.vehicleId}:${t.leg}`) || facts.has(t.factId)) fail();
    keys.add(`${t.driver.personId}:${t.vehicleId}:${t.leg}`); facts.add(t.factId);
  }
  for (const [index, leg] of p.timings.entries()) {
    const conflict = p.timings.slice(0, index).some(other =>
      (leg.driver.personId === other.driver.personId || leg.vehicleId === other.vehicleId)
      && Date.parse(leg.reservationFrom) < Date.parse(other.reservationTo)
      && Date.parse(other.reservationFrom) < Date.parse(leg.reservationTo));
    if (conflict) fail();
  }
  if (canonicalDigest(p)!==q.acceptedPacketDigest) fail();
}
function subjectRow(row: Row): MatchingSubjectRevision {
  return { personId: row.person_id as string, profileRevision: row.profile_revision as number,
    membershipRevision: row.membership_revision as string|null, householdId: row.household_id as string|null,
    householdRevision: row.household_revision as number|null };
}
const comparable = (rows: readonly unknown[]) => canonicalDigest(rows);

export async function provisionStoredMatchingFacts(tx: PublicationTx, qualification: Readonly<MatchingWriterTransactionIdentity>,
  submitted: Readonly<MatchingSourcePacket>): Promise<Readonly<StoredMatchingFactsResult>> {
  try {
  const originalQuery=tx.query, query=originalQuery.bind(tx), q=structuredClone(qualification), p=structuredClone(submitted);
  if (!Object.isFrozen(tx)) fail();
  validate(q,p);
  const key=[p.tenantId,p.occurrenceId], revision=String(p.source.revision), nextInput=p.expectedInputVersion+1;
  const eventDigest=p.eventPreviewDigest;
  const driverQuery=eventDigest ? EVENT_DRIVER_SQL : MATCHING_WRITER_DRIVER_SQL;
  const readEdition=async(inputVersion:number)=>{
    if (!eventDigest) return null;
    if (tx.query!==originalQuery) fail();
    const edition=await readMatchingEventEdition(tx,{tenantId:p.tenantId,occurrenceId:p.occurrenceId,
      occurrenceRevision:p.expectedOccurrenceRevision,inputVersion,previewDigest:eventDigest});
    if (!edition) fail();
    return edition;
  };
  let observedAt="", previous=-Infinity;
  const observe=async()=>{
    if (tx.query!==originalQuery) fail();
    const rows=structuredClone(await query<Row>(MATCHING_WRITER_IDENTITY_SQL)),r=rows[0];
    if (rows.length!==1 || !r || r.database!==q.database || r.database_oid!==q.databaseOid || r.system_identifier!==q.systemIdentifier
      || r.server_address!==q.serverAddress || r.server_port!==q.serverPort || r.backend_pid!==q.backendPid || r.transaction_id!==q.transactionId
      || r.login_role!==q.loginRole || r.actor_role!==q.loginRole || r.superuser!==true || r.can_login!==true
      || r.context_tenant!==p.tenantId || r.context_actor!==p.actorId || r.isolation!=="read committed" || r.read_only!=="off" || !instant(r.database_now)) fail();
    const now=Date.parse(r.database_now);
    if (now<previous || now<Date.parse(p.source.effectiveFrom) || now>=Date.parse(p.source.effectiveTo)
      || now<Date.parse(p.place.confirmedAt) || p.timings.some(t=>Date.parse(t.generatedAt)>now || now>=Date.parse(t.freshnessExpiresAt))) fail();
    previous=now; observedAt=r.database_now;
  };
  await observe();
  await query(MATCHING_WRITER_AUTHORITY_SQL);
  const occurrences=await query<Row>(MATCHING_WRITER_OCCURRENCE_SQL,key),occ=occurrences[0];
  if (occurrences.length!==1 || !occ || occ.tenant_id!==p.tenantId || occ.occurrence_id!==p.occurrenceId
    || occ.revision!==p.expectedOccurrenceRevision || occ.input_version!==p.expectedInputVersion || occ.status!=="scheduled" || occ.kind!==(eventDigest?"one_off":"sunday")) fail();
  await query(MATCHING_WRITER_INPUT_SQL,key);
  await query(`/* matching23:lock-requests */ SELECT request_id FROM public.ride_request WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid ORDER BY request_id FOR UPDATE`,key);
  await query(`/* matching23:lock-offers */ SELECT offer_id FROM public.supply_offer WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid ORDER BY offer_id FOR UPDATE`,key);
  const resources=new Map<string,{kind:string;id:string}>();
  for (const t of p.timings) for (const r of [{kind:"driver",id:t.driver.personId},{kind:"vehicle",id:t.vehicleId}]) resources.set(`${r.kind}:${r.id}`,r);
  for (const [,r] of [...resources].sort(([a],[b])=>a.localeCompare(b,"en"))) await query(
    `/* matching23:resource */ SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('seats:resource:'||$1||':'||$2,0))`,[r.kind,r.id]);
  await observe();
  const requestArgs=[...key,p.request.requestId], requests=structuredClone(await query<Row>(MATCHING_WRITER_REQUEST_SQL,requestArgs)),request=requests[0];
  if (requests.length!==1 || !request || request.tenant_id!==p.tenantId || request.occurrence_id!==p.occurrenceId
    || request.request_id!==p.request.requestId || request.version!==p.request.version || request.occurrence_revision!==p.expectedOccurrenceRevision
    || request.requested_by!==p.request.requestedBy || request.pickup_snapshot_id!==p.request.pickupSnapshotId || request.person_id!==p.request.requestedBy
    || !["before_ask","in_window","after_close","after_resolve_cutoff"].includes(String(request.confirmation_phase))
    || !text(request.address_line) || (request.source!=="entered" && request.source!=="profile")
    || (request.source==="entered" ? request.source_revision!==null : !epoch(request.source_revision,1))
    || !Array.isArray(request.party_ids) || canonicalDigest(request.party_ids)!==canonicalDigest(p.request.party.map(v=>v.personId).sort())) fail();
  const booked:BookedPickupData={tenantId:p.tenantId,snapshotId:p.request.pickupSnapshotId,personId:p.request.requestedBy,
    addressLine:request.address_line,source:request.source,sourceRevision:request.source_revision as number|null};
  const snapshotDigest=bookedPickupDigest(booked);
  if (snapshotDigest!==p.request.snapshotDigest) fail();
  const subjectsArgs=[p.tenantId,p.request.party.map(v=>v.personId).sort()],subjects=structuredClone(await query<Row>(MATCHING_WRITER_SUBJECTS_SQL,subjectsArgs));
  if (comparable(subjects.map(subjectRow))!==canonicalDigest([...p.request.party].sort((a,b)=>a.personId.localeCompare(b.personId,"en")))) fail();
  const contexts=structuredClone(await query<Row>(MATCHING_WRITER_CONTEXT_SQL,key)),c=contexts[0];
  if (contexts.length!==1 || !c || c.held!==false || c.source_input_version!==p.context.sourceInputVersion
    || c.config_revision!==p.context.configRevision || c.config_authority_ref!==p.context.configAuthorityRef || c.policy_digest!==p.context.policyDigest
    || c.matrix_revision!==p.context.matrixRevision || c.matrix_digest!==p.context.matrixDigest || c.matrix_authority_ref!==p.context.matrixAuthorityRef
    || c.matrix_provenance!=="synthetic_external_estimate") fail();
  const matrix:RecordedMatrixSource={matrixRevision:p.context.matrixRevision,venuePlaceId:c.venue_place_id as string,venuePlaceRevision:c.venue_place_revision as number,
    matrixProfile:c.matrix_profile as string,matrixEntries:c.matrix_entries as RecordedMatrixSource["matrixEntries"],matrixProvenance:"synthetic_external_estimate"};
  if (recordedMatrixDigest(matrix)!==p.context.matrixDigest || planningConfigRevision(p.context.configRevision,matrix)!==p.context.effectiveConfigRevision) fail();
  const accept=await query<Row>(`/* matching23:accepted-identity */ SELECT id::text FROM public.identity_user WHERE id=$1::uuid`,[p.source.acceptedBy]);
  if (accept.length!==1 || accept[0]?.id!==p.source.acceptedBy) fail();
  const scope={tenantId:p.tenantId,occurrenceId:p.occurrenceId,occurrenceRevision:p.expectedOccurrenceRevision,requestId:p.request.requestId,
    requestVersion:p.request.version,direction:"outbound" as const,pickupSnapshotId:p.request.pickupSnapshotId,riderIds:p.request.party.map(v=>v.personId)};
  const sourceRow={tenant_id:p.tenantId,revision,qualification:"synthetic-fixture",effective_from:p.source.effectiveFrom,
    effective_to:p.source.effectiveTo,revoked_at:null,database_now:observedAt};
  const validateData=()=>{
    if (!parseCurrentRequestOperationData([{...sourceRow,database_now:observedAt,request_id:p.request.requestId,request_version:p.request.version,
      source_ref:p.operation.sourceRef,speaker_flag:p.operation.speakerFlag,standing_review_valid_until:null}],scope,
      {sourceRef:p.operation.sourceRef,revision,qualification:"synthetic-fixture"})
      || !parseQualifiedPickupPlaceData([{...sourceRow,database_now:observedAt,pickup_snapshot_id:p.request.pickupSnapshotId,snapshot_digest:snapshotDigest,
        source_ref:p.place.sourceRef,place_id:p.place.placeId,place_revision:p.place.placeRevision,precision:p.place.precision,
        confirmed_at:p.place.confirmedAt,provider_result:p.place.providerResult}],booked,
        {sourceRef:p.place.sourceRef,revision,qualification:"synthetic-fixture",productVersion:p.place.productVersion,
          storagePolicyId:p.place.storagePolicyId,coordinateRevision:p.place.coordinateRevision})) fail();
  };
  validateData();
  const edition=await readEdition(p.expectedInputVersion);
  if (edition && (edition.destination.placeId!==matrix.venuePlaceId || edition.destination.revision!==matrix.venuePlaceRevision)) fail();
  const drivers: { args: readonly unknown[]; rows: Row[] }[]=[];
  const timingRows:Row[]=[];
  for (const t of p.timings) {
    const args=[p.tenantId,t.driver.personId,t.vehicleId,t.departureAt,p.occurrenceId,...(eventDigest?[eventDigest]:[])],rows=structuredClone(await query<Row>(driverQuery,args)),d=rows[0];
    if (rows.length!==1 || !d || (edition && (d.timezone!==edition.timezone || d.occurrence_date!==edition.localDate)) || canonicalDigest(subjectRow(d))!==canonicalDigest(t.driver) || d.vehicle_revision!==t.vehicleRevision
      || d.setup_updated_at!==t.setupUpdatedAt || d.setup_exact_milliseconds!==true) fail();
    drivers.push({args,rows});
    timingRows.push({...d,tenant_id:p.tenantId,occurrence_id:p.occurrenceId,driver_person_id:t.driver.personId,vehicle_id:t.vehicleId,leg:t.leg,
      fact_id:t.factId,fixture_ref:p.source.fixtureRef,authority_ref:p.source.authorityRef,source_revision:p.source.revision,
      occurrence_revision:p.expectedOccurrenceRevision,actual_revision:p.expectedOccurrenceRevision,source_input_version:p.context.sourceInputVersion,
      actual_input_version:nextInput,context_source_input_version:p.context.sourceInputVersion,
      config_revision:p.context.configRevision,actual_config_revision:p.context.configRevision,config_authority_ref:p.context.configAuthorityRef,
      actual_config_authority_ref:p.context.configAuthorityRef,effective_config_revision:p.context.effectiveConfigRevision,
      matrix_revision:p.context.matrixRevision,actual_matrix_revision:p.context.matrixRevision,matrix_digest:p.context.matrixDigest,
      recorded_matrix_digest:p.context.matrixDigest,matrix_source_authority_ref:p.context.matrixAuthorityRef,actual_matrix_authority_ref:p.context.matrixAuthorityRef,
      household_id:t.driver.householdId,actual_household_id:d.household_id,household_revision:t.driver.householdRevision,actual_household_revision:d.household_revision,
      actual_vehicle_revision:d.vehicle_revision,actual_setup_updated_at:d.setup_updated_at,
      start_point:t.startPoint,earliest_leave:t.earliestLeave,origin_place_id:t.originPlaceId,origin_place_revision:t.originPlaceRevision,
      destination_place_id:t.destinationPlaceId,destination_place_revision:t.destinationPlaceRevision,
      venue_place_id:matrix.venuePlaceId,venue_place_revision:matrix.venuePlaceRevision,matrix_profile:matrix.matrixProfile,
      matrix_entries:matrix.matrixEntries,matrix_provenance:matrix.matrixProvenance,status:"scheduled",kind:occ.kind,event_preview_digest:eventDigest,held:false,
      departure_at:t.departureAt,reservation_from:t.reservationFrom,reservation_to:t.reservationTo,
      approach_minutes:t.approachMinutes,return_minutes:t.returnMinutes,buffer_minutes:t.bufferMinutes,
      provenance_kind:"synthetic_fixture",provenance_ref:t.provenanceRef,persistence_allowed:true,
      generated_at:t.generatedAt,freshness_expires_at:t.freshnessExpiresAt,database_now:observedAt});
  }
  const timingParser=createStoredFixtureTimingDataParser({fixtureRef:p.source.fixtureRef,authorityRef:p.source.authorityRef,sourceRevision:p.source.revision,
    matrixIdentity:{recordedMatrixDigest,planningConfigRevision}});
  const validateTiming=()=>{
    for (const t of p.timings) {
      const matching=timingRows.filter(r=>r.driver_person_id===t.driver.personId && r.vehicle_id===t.vehicleId && (!eventDigest || r.leg===t.leg));
      if (!timingParser({tenantId:p.tenantId,occurrenceId:p.occurrenceId,occurrenceRevision:p.expectedOccurrenceRevision,inputVersion:nextInput,
        ...(eventDigest?{eventPreviewDigest:eventDigest}:{}),driverId:t.driver.personId,vehicleId:t.vehicleId,legs:matching.map(r=>r.leg as "outbound"|"return"),startPoint:t.startPoint,earliestLeave:t.earliestLeave},
        matching.map(r=>({...r,database_now:observedAt})),observedAt)) fail();
    }
  };
  validateTiming();
  const oldRows: {args:readonly unknown[];replace:MatchingSourcePacket["operation"]["replaces"];table:string;idColumn:string;version:number|null}[]=[];
  for (const [kind,table,idColumn,id,versionParam,replaces] of [
    ["operation","matching_request_operation_fact","request_id",p.request.requestId,p.request.version,p.operation.replaces],
    ["place","matching_pickup_place_fact","pickup_snapshot_id",p.request.pickupSnapshotId,null,p.place.replaces]
  ] as const) {
    const sql=`/* matching23:current-${kind} */ SELECT source_ref,revision::text FROM public.${table} WHERE tenant_id=$1::uuid AND ${idColumn}=$2::uuid${versionParam===null?"":" AND request_version=$3"} AND revoked_at IS NULL FOR UPDATE`;
    const args=versionParam===null?[p.tenantId,id]:[p.tenantId,id,versionParam],rows=structuredClone(await query<Row>(sql,args));
    if (replaces===null ? rows.length!==0 : rows.length!==1 || rows[0]?.source_ref!==replaces.sourceRef || rows[0]?.revision!==replaces.revision
      || BigInt(revision)<=BigInt(replaces.revision)) fail();
    oldRows.push({args,replace:replaces,table,idColumn,version:versionParam});
  }
  await observe(); validateData(); validateTiming(); await readEdition(p.expectedInputVersion);
  // All actual source/identity/revision checks precede the first write. Record
  // the existing immutable SQL13 request-version identity before referencing it.
  await query(`/* matching23:capture-request */ INSERT INTO public.dispatch_request_revision(tenant_id,request_id,request_version,occurrence_id,pickup_snapshot_id,captured_at)
    VALUES($1::uuid,$2::uuid,$3,$4::uuid,$5::uuid,clock_timestamp()) ON CONFLICT(tenant_id,request_id,request_version) DO NOTHING`,
    [p.tenantId,p.request.requestId,p.request.version,p.occurrenceId,p.request.pickupSnapshotId]);
  const captured=await query<Row>(`/* matching23:captured-request */ SELECT occurrence_id::text,pickup_snapshot_id::text FROM public.dispatch_request_revision
    WHERE tenant_id=$1::uuid AND request_id=$2::uuid AND request_version=$3`,[p.tenantId,p.request.requestId,p.request.version]);
  if (captured.length!==1 || captured[0]?.occurrence_id!==p.occurrenceId || captured[0]?.pickup_snapshot_id!==p.request.pickupSnapshotId) fail();
  for (const sourceRef of [p.operation.sourceRef,p.place.sourceRef,...p.timings.map(t=>t.sourceRef)]) {
    const rows=await query<Row>(MATCHING_WRITER_INSERT_SOURCE_SQL,[p.tenantId,sourceRef,revision,p.occurrenceId,p.expectedOccurrenceRevision,nextInput,
      p.source.provenanceRef,q.acceptedPacketDigest,q.operationAuthorityRef,p.source.acceptedBy,p.source.acceptedAt,
      p.source.acceptanceAuthorityRef,p.source.effectiveFrom,p.source.effectiveTo]);
    if (rows.length!==1 || rows[0]?.revision!==revision) fail();
  }
  for (const old of oldRows) if (old.replace) {
    const rows=await query<Row>(`/* matching23:revoke */ UPDATE public.${old.table} SET revoked_at=$1::timestamptz WHERE tenant_id=$2::uuid
      AND source_ref=$3 AND revision=$4::bigint AND ${old.idColumn}=$5::uuid${old.version===null?"":" AND request_version=$6"}
      AND revoked_at IS NULL RETURNING revision::text`,
      [observedAt,p.tenantId,old.replace.sourceRef,old.replace.revision,old.args[1],...(old.version===null?[]:[old.version])]);
    if (rows.length!==1 || rows[0]?.revision!==old.replace.revision) fail();
  }
  const base=[p.tenantId,p.request.requestId,p.request.version,p.occurrenceId,p.request.pickupSnapshotId,p.request.requestedBy,revision];
  const op=await query<Row>(MATCHING_WRITER_INSERT_OPERATION_SQL,[...base,p.operation.sourceRef,nextInput,p.source.effectiveFrom,p.source.effectiveTo,p.operation.speakerFlag]);
  if (op.length!==1 || op[0]?.revision!==revision) fail();
  const place=await query<Row>(MATCHING_WRITER_INSERT_PLACE_SQL,[...base,p.place.sourceRef,nextInput,p.source.effectiveFrom,p.source.effectiveTo,
    snapshotDigest,p.place.placeId,p.place.placeRevision,p.place.precision,p.place.confirmedAt,JSON.stringify(p.place.providerResult)]);
  if (place.length!==1 || place[0]?.revision!==revision) fail();
  for (const t of p.timings) {
    const rows=await query<Row>(MATCHING_WRITER_INSERT_TIMING_SQL,[p.tenantId,t.factId,p.source.fixtureRef,p.source.authorityRef,p.source.revision,
      p.occurrenceId,p.expectedOccurrenceRevision,p.context.sourceInputVersion,p.context.configRevision,p.context.configAuthorityRef,p.context.effectiveConfigRevision,
      p.context.matrixRevision,p.context.matrixDigest,p.context.matrixAuthorityRef,t.driver.personId,t.vehicleId,t.vehicleRevision,t.driver.householdId,
      t.driver.householdRevision,t.setupUpdatedAt,t.leg,t.startPoint,t.earliestLeave,t.originPlaceId,t.originPlaceRevision,t.destinationPlaceId,t.destinationPlaceRevision,
      t.departureAt,t.reservationFrom,t.reservationTo,t.approachMinutes,t.returnMinutes,t.bufferMinutes,t.provenanceRef,t.generatedAt,t.freshnessExpiresAt,
      t.sourceRef,revision,q.acceptedPacketDigest]);
    if (rows.length!==1 || rows[0]?.fact_id!==t.factId) fail();
  }
  const advanced=await query<Row>(MATCHING_WRITER_ADVANCE_SQL,[...key,p.expectedOccurrenceRevision,p.expectedInputVersion]);
  if (advanced.length!==1 || advanced[0]?.input_version!==nextInput) fail();
  // Re-observe same-Tx source editions after every caused write/lock wait. Do not
  // repin geometry/context source_input_version to the new aggregate input.
  if (comparable(await query<Row>(MATCHING_WRITER_REQUEST_SQL,requestArgs))!==comparable(requests)
    || comparable(await query<Row>(MATCHING_WRITER_SUBJECTS_SQL,subjectsArgs))!==comparable(subjects)
    || comparable(await query<Row>(MATCHING_WRITER_CONTEXT_SQL,key))!==comparable(contexts)) fail();
  for (const d of drivers) if (comparable(await query<Row>(driverQuery,d.args))!==comparable(d.rows)) fail();
  await observe(); validateData(); validateTiming(); await readEdition(nextInput);
  return Object.freeze({tenantId:p.tenantId,occurrenceId:p.occurrenceId,inputVersion:nextInput,packetDigest:q.acceptedPacketDigest,
    snapshotDigest,requestId:p.request.requestId,requestVersion:p.request.version,
    operation:Object.freeze({sourceRef:p.operation.sourceRef,revision,qualification:"synthetic-fixture"}),
    place:Object.freeze({sourceRef:p.place.sourceRef,revision,qualification:"synthetic-fixture",productVersion:p.place.productVersion,
      storagePolicyId:p.place.storagePolicyId,coordinateRevision:p.place.coordinateRevision}),timingFactIds:Object.freeze(p.timings.map(t=>t.factId))});
  } catch { return fail(); }
}
