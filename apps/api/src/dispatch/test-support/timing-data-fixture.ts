/** Fictional protocol fixture promoted from D48 assembly001; scripted SQL only. */
/** D50 authorfixture-derived DATA ONLY, original test/ports/custody removed.
 * Exact production source008 untouched; REAL canonical matrix identity used. */
import type {MatrixEntry} from "../../../../../packages/geo/src/matrix.ts";
import type {SupplyRecordedMatrixSource} from "../../../../../packages/domain/supply/src/stored-fixture-ports.ts";
import type {TimingScope} from "../../../../../packages/domain/supply/src/offers.ts";
// The stored timing transcript needs the four fixture identities only.
const tenant="10000000-0000-4000-8000-000000000001",actorId="20000000-0000-4000-8000-000000000001";
const vehicle="30000000-0000-4000-8000-000000000001",occurrence="40000000-0000-4000-8000-000000000001";
import {recordedMatrixDigest,planningConfigRevision} from "../../../../../packages/domain/dispatch/src/recorded-matrix-source.ts";
const scope:TimingScope={tenantId:tenant,occurrenceId:occurrence,occurrenceRevision:1,inputVersion:2,
 driverId:actorId,vehicleId:vehicle,legs:["outbound","return"],startPoint:"Synthetic Riverside origin",earliestLeave:"09:00"};
const fixtureRef="T6-explicit-fictional-sunday-v1",authorityRef="T6-disposable-authority-record";
const home={placeId:"fictional-home",revision:1},venue={placeId:"fictional-venue",revision:2};
function cells():MatrixEntry[]{return (["outbound","return"] as const).map(leg=>{
 const bucket=leg==="outbound"?"2026-10-18T13":"2026-10-18T17";
 return {from:leg==="outbound"?home:venue,to:leg==="outbound"?venue:home,profile:"drive",departureBucket:bucket,
 result:{provider:"geoapify",product_version:"fictional-explicit-matrix-v1",coordinate_revision:1,profile:"drive",departure_bucket:bucket,
 generated_at:"2026-10-15T15:00:00Z",freshness_expires_at:"2026-10-19T15:00:00Z",storage_policy_id:"fictional-only-storage",persistence_allowed:true,
 attribution:"Explicit fictional estimate; no provider request executed",result:{seconds:1200,measured:true}}};});}
// Unit protocol stub only: not an implementation of D48's canonical schemas.
// A separate source-contract execution binds the exact frozen D48 exports.
const protocolIdentity={recordedMatrixDigest,planningConfigRevision};
function matrixSource(r:{actual_matrix_revision:string;venue_place_id:string;venue_place_revision:number;matrix_profile:string;matrix_entries:MatrixEntry[];matrix_provenance:string}):SupplyRecordedMatrixSource {
 return {matrixRevision:r.actual_matrix_revision,venuePlaceId:r.venue_place_id,venuePlaceRevision:r.venue_place_revision,matrixProfile:r.matrix_profile,
 matrixEntries:r.matrix_entries,matrixProvenance:r.matrix_provenance as SupplyRecordedMatrixSource['matrixProvenance']};
}
function row(leg:"outbound"|"return"){
 const origin=leg==="outbound"?home:venue,destination=leg==="outbound"?venue:home;
 const r={tenant_id:tenant,occurrence_id:occurrence,driver_person_id:actorId,vehicle_id:vehicle,leg,
 fact_id:leg==="outbound"?"90000000-0000-4000-8000-000000000001":"90000000-0000-4000-8000-000000000002",
 fixture_ref:fixtureRef,authority_ref:authorityRef,source_revision:1,occurrence_revision:1,source_input_version:2,matrix_digest:"",
 config_revision:"fictional-config-v1",actual_config_revision:"fictional-config-v1",context_source_input_version:2,config_authority_ref:"fixture-config-authority",actual_config_authority_ref:"fixture-config-authority",effective_config_revision:"",
 matrix_revision:"fictional-matrix-v1",actual_matrix_revision:"fictional-matrix-v1",recorded_matrix_digest:"",matrix_source_authority_ref:"fixture-matrix-authority",actual_matrix_authority_ref:"fixture-matrix-authority",actual_revision:1,actual_input_version:2,
 occurrence_date:"2026-10-18",timezone:"America/New_York",status:"scheduled",kind:"sunday",held:false,matrix_provenance:"synthetic_external_estimate",
 context_tenant:tenant,context_actor:actorId,actor_role:"seats_app",login_role:"seats_app",isolation:"read committed",
 household_revision:4,actual_household_revision:4,household_id:"60000000-0000-4000-8000-000000000001",actual_household_id:"60000000-0000-4000-8000-000000000001",
 vehicle_revision:3,actual_vehicle_revision:3,setup_updated_at:"2026-10-15T12:00:00Z",actual_setup_updated_at:"2026-10-15T12:00:00Z",
 start_point:scope.startPoint,earliest_leave:scope.earliestLeave,departure_date:"2026-10-18",departure_local:leg==="outbound"?"09:10:00":"13:10:00",
 origin_place_id:origin.placeId,origin_place_revision:origin.revision,destination_place_id:destination.placeId,destination_place_revision:destination.revision,
 venue_place_id:venue.placeId,venue_place_revision:venue.revision,matrix_profile:"drive",matrix_entries:cells(),
 departure_at:leg==="outbound"?"2026-10-18T13:10:00Z":"2026-10-18T17:10:00Z",
 reservation_from:leg==="outbound"?"2026-10-18T13:00:00Z":"2026-10-18T17:00:00Z",
 reservation_to:leg==="outbound"?"2026-10-18T14:00:00Z":"2026-10-18T18:00:00Z",
 approach_minutes:10,return_minutes:20,buffer_minutes:5,provenance_kind:"synthetic_fixture",provenance_ref:"declared-scenario-interval-v1",persistence_allowed:true,
 generated_at:"2026-10-15T15:00:00Z",freshness_expires_at:"2026-10-19T15:00:00Z",database_now:"2026-10-16T15:00:00Z"};
 r.matrix_digest=protocolIdentity.recordedMatrixDigest(matrixSource(r));r.recorded_matrix_digest=r.matrix_digest;
 r.effective_config_revision=protocolIdentity.planningConfigRevision(r.actual_config_revision,matrixSource(r));return r;
}

function fixture(){return{rows:[row("outbound"),row("return")]};}
export {fixture as storedTimingFixture,scope as storedTimingScope,protocolIdentity as storedTimingIdentity,fixtureRef,authorityRef};
