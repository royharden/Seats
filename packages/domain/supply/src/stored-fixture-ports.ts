import type { Tx } from "@seats/db";
import { createTravelMatrix, departureBucket, type MatrixEntry } from "../../../geo/src/matrix.ts";
import { parseInstant } from "../../../geo/src/types.ts";
import { assertIsoDate } from "../../people/src/dates.ts";
import { validWindows, type SupplyPorts, type TimingScope, type OfferWindow } from "./offers.ts";
import type { HeldPublicationSupplyAccess } from "../../dispatch/src/producer-bindings.ts";

/** Only a real disposable synthetic runtime owner supplies these exact refs.
 * They select provisioned SQL facts; they are not browser authority or a live
 * provider configuration. Missing/stale facts hold. No network/transaction setup.
 * Caller already holds canonical authority, occurrence/input and resources in RC.
 * D45 owns numbered storage/seed/runtime; D48 owns canonical planning matrix and
 * reviewed custody export. No production timing authority is implemented here.
 */
export interface StoredFixtureTimingOptions {
 fixtureRef:string; authorityRef:string; sourceRevision:number;
 /** Exact D48 recorded-matrix-source.ts exports, bound by Foundation after
  * review/adoption. No local digest implementation or production default. */
 matrixIdentity:{recordedMatrixDigest(source:SupplyRecordedMatrixSource):string;
   planningConfigRevision(configRevision:string,source:SupplyRecordedMatrixSource):string};
}
export interface StoredFixtureSupplyOptions extends StoredFixtureTimingOptions {publicationCustody:SupplyPorts["publicationCustody"]}
/** Provisional type-only consumer of D48 matrix-contract-001. Replace/reconcile
 * with actual adopted export at integration; no matrix policy/algorithm here. */
export interface SupplyRecordedMatrixSource {
 matrixRevision:string;venuePlaceId:string;venuePlaceRevision:number;matrixProfile:string;
 matrixEntries:readonly MatrixEntry[];matrixProvenance:"synthetic_external_estimate"|"provider_record";
}
interface TimingRow extends Record<string,unknown> {
 tenant_id:string;occurrence_id:string;driver_person_id:string;vehicle_id:string;leg:"outbound"|"return";
 fact_id:string;fixture_ref:string;authority_ref:string;source_revision:number;occurrence_revision:number;source_input_version:number;matrix_digest:string;
 config_revision:string;actual_config_revision:string;config_authority_ref:string;actual_config_authority_ref:string;effective_config_revision:string;
 matrix_revision:string;actual_matrix_revision:string;recorded_matrix_digest:string;matrix_source_authority_ref:string;actual_matrix_authority_ref:string;
 context_source_input_version:number;actual_revision:number;actual_input_version:number;
 occurrence_date:string;timezone:string;status:string;kind:string;held:boolean;matrix_provenance:string;
 context_tenant:string;context_actor:string;actor_role:string;login_role:string;isolation:string;
 household_revision:number;actual_household_revision:number;household_id:string;actual_household_id:string;
 vehicle_revision:number;actual_vehicle_revision:number;setup_updated_at:string;actual_setup_updated_at:string;
 start_point:string;earliest_leave:string;departure_date:string;departure_local:string;
 origin_place_id:string;origin_place_revision:number;destination_place_id:string;destination_place_revision:number;
 venue_place_id:string;venue_place_revision:number;matrix_profile:string;matrix_entries:MatrixEntry[];
 departure_at:string;reservation_from:string;reservation_to:string;approach_minutes:number;return_minutes:number;buffer_minutes:number;
 provenance_kind:string;provenance_ref:string;persistence_allowed:boolean;generated_at:string;freshness_expires_at:string;database_now:string;
}
const utc=(value:string)=>`to_char(${value} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
/** One coherent real SQL read. Current physical setup/member/household and the
 * canonical planning tuple are joined, not supplied as fixture authority JSON. */
function timingSql(event: boolean) {
 const timezone = event ? "e.timezone" : "t.timezone";
 return `/* supply:stored-fixture-timing */ WITH observed AS MATERIALIZED (SELECT clock_timestamp() AS now)
 SELECT f.tenant_id::text,f.occurrence_id::text,f.driver_person_id::text,f.vehicle_id::text,f.leg,f.fact_id::text,
 f.fixture_ref,f.authority_ref,f.source_revision,f.occurrence_revision,f.source_input_version,f.matrix_digest,f.config_revision,
 f.config_authority_ref,c.config_authority_ref AS actual_config_authority_ref,f.effective_config_revision,
 f.matrix_revision,mx.matrix_revision AS actual_matrix_revision,mx.matrix_digest AS recorded_matrix_digest,
 f.matrix_source_authority_ref,mx.source_authority_ref AS actual_matrix_authority_ref,
 c.config_revision AS actual_config_revision,c.source_input_version AS context_source_input_version,o.revision AS actual_revision,o.input_version AS actual_input_version,
 o.local_date::text AS occurrence_date,${timezone} AS timezone,${event ? "e.preview_digest AS event_preview_digest," : ""}o.status,o.kind,c.held,mx.matrix_provenance,
 current_setting('seats.tenant_id',true) AS context_tenant,current_setting('seats.actor_id',true) AS context_actor,
 current_user AS actor_role,session_user AS login_role,current_setting('transaction_isolation') AS isolation,
 f.household_revision,h.revision AS actual_household_revision,f.household_id::text,h.household_id::text AS actual_household_id,
 f.vehicle_revision,pv.revision AS actual_vehicle_revision,f.setup_updated_at::text,s.updated_at::text AS actual_setup_updated_at,
 f.start_point,to_char(f.earliest_leave,'HH24:MI') AS earliest_leave,
 (f.departure_at AT TIME ZONE ${timezone})::date::text AS departure_date,to_char(f.departure_at AT TIME ZONE ${timezone},'HH24:MI:SS') AS departure_local,
 f.origin_place_id,f.origin_place_revision,f.destination_place_id,f.destination_place_revision,mx.venue_place_id,mx.venue_place_revision,mx.matrix_profile,mx.matrix_entries,
 ${utc('f.departure_at')} AS departure_at,${utc('f.reservation_from')} AS reservation_from,${utc('f.reservation_to')} AS reservation_to,
 f.approach_minutes,f.return_minutes,f.buffer_minutes,f.provenance_kind,f.provenance_ref,f.persistence_allowed,
 ${utc('f.generated_at')} AS generated_at,${utc('f.freshness_expires_at')} AS freshness_expires_at,${utc('observed.now')} AS database_now
 FROM supply_fixture_timing_fact f JOIN occurrence o ON o.tenant_id=f.tenant_id AND o.occurrence_id=f.occurrence_id
 JOIN tenant t ON t.tenant_id=o.tenant_id
 ${event ? `JOIN one_off_event e ON e.tenant_id=o.tenant_id AND e.occurrence_id=o.occurrence_id AND o.kind='one_off'
    AND e.preview_digest=$9` : ""}
 JOIN dispatch_planning_context c ON c.tenant_id=o.tenant_id AND c.occurrence_id=o.occurrence_id
 JOIN dispatch_recorded_matrix mx ON mx.tenant_id=c.tenant_id AND mx.matrix_revision=c.matrix_revision
 ${event ? "AND mx.venue_place_id=e.destination_place_id AND mx.venue_place_revision=e.destination_revision" : ""}
 JOIN membership m ON m.tenant_id=f.tenant_id AND m.person_id=f.driver_person_id AND 'member'=ANY(m.capabilities)
 JOIN people_profile p ON p.tenant_id=m.tenant_id AND p.person_id=m.person_id AND p.account_state='claimed'
 JOIN supply_driver_setup s ON s.tenant_id=f.tenant_id AND s.person_id=f.driver_person_id AND s.driving_vehicle_id=f.vehicle_id
   AND s.volunteering='driving' AND s.license_attested_at IS NOT NULL
 JOIN supply_vehicle v ON v.tenant_id=f.tenant_id AND v.vehicle_id=f.vehicle_id AND v.retired_at IS NULL
 JOIN supply_physical_vehicle pv ON pv.vehicle_id=v.vehicle_id AND pv.retired_at IS NULL
 CROSS JOIN observed
 JOIN household_member hm ON hm.tenant_id=m.tenant_id AND hm.person_id=m.person_id AND hm.left_on IS NULL
   AND hm.joined_on<=(observed.now AT TIME ZONE ${timezone})::date
 JOIN household h ON h.tenant_id=hm.tenant_id AND h.household_id=hm.household_id AND h.household_id=v.household_id
 WHERE f.tenant_id=$1::uuid AND f.occurrence_id=$2::uuid AND f.driver_person_id=$3::uuid AND f.vehicle_id=$4::uuid
   AND f.leg=ANY($5::text[]) AND f.fixture_ref=$6 AND f.authority_ref=$7 AND f.source_revision=$8`;
}
export const STORED_FIXTURE_TIMING_SQL=timingSql(false);
const EVENT_FIXTURE_TIMING_SQL=timingSql(true);
const text=(v:unknown):v is string=>typeof v==="string" && !!v.trim();
const natural=(v:unknown,min=0):v is number=>Number.isSafeInteger(v) && Number(v)>=min;
const duration=(v:unknown):v is number=>typeof v==="number" && Number.isFinite(v) && v>=0;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createStoredFixtureSupplyPorts(options:StoredFixtureSupplyOptions):SupplyPorts {
 const {publicationCustody}=options;
 if(typeof publicationCustody!=="function")throw new Error("Explicit reviewed publication custody adapter required");
 return {publicationCustody,timing:createTimingRead(options,{kind:"self"})};
}
/** Read-only held preparation/publication consumer. Actual private repository
 * capability is mandatory and bracketed; never accepts a serialized grant DTO,
 * bool flag, self-driver cookie or worker lease as this source permission. */
export function createHeldStoredFixtureTimingReader(options:StoredFixtureTimingOptions){
 const stable={...options,matrixIdentity:{...options.matrixIdentity}};
 return async(tx:Tx,input:Readonly<TimingScope>,access:HeldPublicationSupplyAccess<Tx>)=>{
  if(!access || typeof access.assertCurrent!=="function")throw new Error("Held source capability required");
  return createTimingRead(stable,{kind:"held",access})(tx,input);
 };
}
function createTimingRead(options:StoredFixtureTimingOptions,mode:{kind:"self"}|{kind:"held";access:HeldPublicationSupplyAccess<Tx>}):SupplyPorts["timing"]{
 const parse=createStoredFixtureTimingDataParser(options);
 const {fixtureRef,authorityRef,sourceRevision}=options;
 return async(tx:Tx,input:Readonly<TimingScope>)=>{
  if(!text(fixtureRef)||!text(authorityRef)||!natural(sourceRevision,1))return null;
  const scope=Object.freeze({...input,legs:Object.freeze([...input.legs])});
  const sourceScope=Object.freeze({tenantId:scope.tenantId,occurrenceId:scope.occurrenceId,inputVersion:String(scope.inputVersion)});
  if(mode.kind==="held")await mode.access.assertCurrent(tx,sourceScope);
  const rows=structuredClone(await tx.query<TimingRow>(scope.eventPreviewDigest ? EVENT_FIXTURE_TIMING_SQL : STORED_FIXTURE_TIMING_SQL,[scope.tenantId,scope.occurrenceId,scope.driverId,scope.vehicleId,
    [...scope.legs],fixtureRef,authorityRef,sourceRevision,...(scope.eventPreviewDigest ? [scope.eventPreviewDigest] : [])]));
  if(mode.kind==="held")await mode.access.assertCurrent(tx,sourceScope);
  // Transport authority remains HERE, never in the reusable DATA interpreter.
  if(rows.some(r=>!r || r.context_tenant!==scope.tenantId || (mode.kind==="self"?r.context_actor!==scope.driverId:!uuid.test(r.context_actor))
    ||r.actor_role!=="seats_app"||r.login_role!=="seats_app"||r.isolation!=="read committed"))return null;
  return parse(scope,rows);
 };
}
/** Pure interpretation of exact selected timing/matrix DATA. No Tx, role,
 * purpose, held token, worker access or publication permission is accepted.
 * observedAt is a source observation supplied by the scoped outer owner; its
 * value is checked as data and never attests that an actual read occurred. */
export function createStoredFixtureTimingDataParser(options:StoredFixtureTimingOptions){
 const {fixtureRef,authorityRef,sourceRevision}=options;
 const {recordedMatrixDigest,planningConfigRevision}=options.matrixIdentity??{};
 if(typeof recordedMatrixDigest!=="function" || typeof planningConfigRevision!=="function")throw new Error("Explicit canonical recorded-matrix identity exports required");
 return (input:Readonly<TimingScope>,rawRows:readonly Readonly<Record<string,unknown>>[],observedAt?:string):Awaited<ReturnType<SupplyPorts["timing"]>>=>{
  try{
   if(!text(fixtureRef)||!text(authorityRef)||!natural(sourceRevision,1)||!input||!Array.isArray(input.legs)||!Array.isArray(rawRows)
     ||![input.tenantId,input.occurrenceId,input.driverId,input.vehicleId].every(v=>typeof v==='string'&&uuid.test(v))
     ||!natural(input.occurrenceRevision,1)||!natural(input.inputVersion)||input.legs.length<1||input.legs.length>2
     ||new Set(input.legs).size!==input.legs.length||input.legs.some(l=>l!=='outbound'&&l!=='return')||!text(input.startPoint)
     ||typeof input.earliestLeave!=='string'||!/^([01]\d|2[0-3]):[0-5]\d$/.test(input.earliestLeave)
     ||rawRows.some(r=>!r||typeof r!=="object"||Array.isArray(r)))return null;
   const scope=structuredClone(input),rows=structuredClone(rawRows) as TimingRow[];
  if(scope.eventPreviewDigest !== undefined && (typeof scope.eventPreviewDigest !== "string" || !/^[a-f0-9]{64}$/.test(scope.eventPreviewDigest)))return null;
  if(rows.length!==scope.legs.length || new Set(rows.map(r=>r.leg)).size!==scope.legs.length)return null;
  const windows:OfferWindow[]=[];
  for(const r of rows){
   if(r.tenant_id!==scope.tenantId || r.occurrence_id!==scope.occurrenceId || r.driver_person_id!==scope.driverId || r.vehicle_id!==scope.vehicleId || !scope.legs.includes(r.leg)
    || !uuid.test(r.fact_id) || r.fixture_ref!==fixtureRef || r.authority_ref!==authorityRef || r.source_revision!==sourceRevision
    || r.occurrence_revision!==scope.occurrenceRevision || r.actual_revision!==scope.occurrenceRevision
    || !natural(r.source_input_version) || r.source_input_version>scope.inputVersion || r.actual_input_version!==scope.inputVersion
    || !natural(r.context_source_input_version) || r.context_source_input_version>scope.inputVersion
    || !text(r.config_revision) || r.config_revision!==r.actual_config_revision || r.status!=="scheduled" || r.kind!==(scope.eventPreviewDigest ? "one_off" : "sunday") || (scope.eventPreviewDigest !== undefined && r.event_preview_digest!==scope.eventPreviewDigest) || r.held!==false
    || !text(r.config_authority_ref) || r.config_authority_ref!==r.actual_config_authority_ref
    || !text(r.matrix_revision) || r.matrix_revision!==r.actual_matrix_revision || !text(r.matrix_source_authority_ref) || r.matrix_source_authority_ref!==r.actual_matrix_authority_ref
    || r.household_id!==r.actual_household_id || !uuid.test(r.household_id) || !natural(r.household_revision) || r.household_revision!==r.actual_household_revision
    || !natural(r.vehicle_revision,1) || r.vehicle_revision!==r.actual_vehicle_revision || !text(r.setup_updated_at) || r.setup_updated_at!==r.actual_setup_updated_at
    || r.start_point!==scope.startPoint || r.earliest_leave!==scope.earliestLeave || r.departure_date!==r.occurrence_date
    || !/^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(r.departure_local) || r.departure_local<scope.earliestLeave+":00"
    || !text(r.origin_place_id) || !natural(r.origin_place_revision) || !text(r.destination_place_id) || !natural(r.destination_place_revision)
    || !text(r.venue_place_id) || !natural(r.venue_place_revision) || !text(r.matrix_profile) || r.matrix_provenance!=="synthetic_external_estimate"
    || r.provenance_kind!=="synthetic_fixture" || !text(r.provenance_ref) || r.persistence_allowed!==true
    || ![r.approach_minutes,r.return_minutes,r.buffer_minutes].every(duration) || !Array.isArray(r.matrix_entries))return null;
   const venueEnd=r.leg==="outbound"?{id:r.destination_place_id,revision:r.destination_place_revision}:{id:r.origin_place_id,revision:r.origin_place_revision};
   if(venueEnd.id!==r.venue_place_id || venueEnd.revision!==r.venue_place_revision)return null;
   try{
    for(const instant of [r.database_now,observedAt??r.database_now,r.generated_at,r.freshness_expires_at,r.departure_at,r.reservation_from,r.reservation_to])assertIsoDate(instant.slice(0,10));
    const source:SupplyRecordedMatrixSource={matrixRevision:r.actual_matrix_revision,venuePlaceId:r.venue_place_id,venuePlaceRevision:r.venue_place_revision,
      matrixProfile:r.matrix_profile,matrixEntries:r.matrix_entries,matrixProvenance:"synthetic_external_estimate"};
    if(r.matrix_digest!==r.recorded_matrix_digest || recordedMatrixDigest(source)!==r.matrix_digest
      || planningConfigRevision(r.actual_config_revision,source)!==r.effective_config_revision)return null;
    const observed=parseInstant(r.database_now,"database now"),now=parseInstant(observedAt??r.database_now,"evaluation clock"),generated=parseInstant(r.generated_at,"generated"),expires=parseInstant(r.freshness_expires_at,"expiry");
    const departure=parseInstant(r.departure_at,"departure"),from=parseInstant(r.reservation_from,"reservation from"),to=parseInstant(r.reservation_to,"reservation to");
    if(observed>now || generated>observed || now>=expires || generated>=expires)return null;
    // Stored synthetic external matrix uses the same explicit primary-provider
    // persistence rules as D48. Google/raw derived commitments are never enabled.
    for(const cell of r.matrix_entries){
      if(!cell?.result || cell.result.provider!=="geoapify" || cell.result.persistence_allowed!==true
        || !text(cell.result.storage_policy_id) || !text(cell.result.product_version) || !text(cell.result.attribution))return null;
      // Edition identity and an unexpired selected lookup do not certify that
      // source evidence already exists. Validate every bound cell against this
      // same observed DB clock, including cells not selected for the first leg.
      assertIsoDate(cell.result.generated_at.slice(0,10));
      assertIsoDate(cell.result.freshness_expires_at.slice(0,10));
      const cellGenerated=parseInstant(cell.result.generated_at,"matrix generated"),cellExpires=parseInstant(cell.result.freshness_expires_at,"matrix expiry");
      if(cellGenerated>observed || (observedAt!==undefined && now>=cellExpires) || cellGenerated>=cellExpires)return null;
    }
    const matrix=createTravelMatrix(r.matrix_entries,{provider:"geoapify",profile:r.matrix_profile,now:observedAt??r.database_now});
    const trip=matrix.lookup({placeId:r.origin_place_id,revision:r.origin_place_revision},{placeId:r.destination_place_id,revision:r.destination_place_revision},departureBucket(r.departure_at));
    if(trip.minutes===null || trip.quality!=="exact" || !duration(trip.minutes)
      || from>departure-r.approach_minutes*60000 || to<departure+(trip.minutes+r.return_minutes+r.buffer_minutes)*60000)return null;
    windows.push({leg:r.leg,from:r.reservation_from,to:r.reservation_to,
      recordedFact:{factId:r.fact_id,sourceRevision:r.source_revision,matrixRevision:r.actual_matrix_revision,matrixDigest:r.matrix_digest,
        effectiveConfigRevision:r.effective_config_revision,departureAt:r.departure_at},provenance:{kind:"synthetic_fixture",
      reference:`${fixtureRef}:${r.fact_id}:${sourceRevision}:${r.provenance_ref}`,persistenceAllowed:true,
      approachMinutes:r.approach_minutes,returnMinutes:r.return_minutes,bufferMinutes:r.buffer_minutes}});
   }catch{return null;}
  }
  const result={scope:{...scope,legs:[...scope.legs]},windows};return validWindows({...scope,legs:[...scope.legs]},result)?result:null;
  }catch{return null;}
 };
}
