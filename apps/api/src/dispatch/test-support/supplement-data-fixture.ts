/** Fictional protocol fixture promoted from D48 assembly001; scripted SQL only. */
/** D50 authorfixture-derived DATA ONLY: no held access/grant/consent/policy.
 * This helper constructs scripted source values; it confers NO authority. */
import type {StoredYes} from "../../../../../packages/domain/supply/src/matching-supply.ts";
import {storedTimingFixture,storedTimingScope,storedTimingIdentity,fixtureRef,authorityRef} from "./timing-data-fixture.ts";
const CHILD='11111111-1111-4111-8111-111111111111',OFFER='77777777-7777-4777-8777-777777777777',LEADER='99999999-9999-4999-8999-999999999999';
type Row=Record<string,unknown>;
function fixture(){
 const tf=storedTimingFixture(),ts=structuredClone(storedTimingScope),t=tf.rows[0]!;
 const scope={tenantId:ts.tenantId,occurrenceId:ts.occurrenceId,inputVersion:String(ts.inputVersion)};
 const stored:StoredYes={offer_id:OFFER,occurrence_id:ts.occurrenceId,sunday:'2026-10-18',driver_person_id:ts.driverId,vehicle_id:ts.vehicleId,
  status:'confirmed',source:'friday_yes',phase:'before_cutoff',channel:'app',answered_at:'2026-10-15T16:00:00Z',show_phone_on_day:false,
  household_revision:4,vehicle_revision:3,start_point:ts.startPoint,earliest_leave:ts.earliestLeave,legs:['outbound','return'],ride_alongs:[CHILD],
  occupancy:{outbound:{declared_by:ts.driverId,declared_at:'2026-10-15T16:00:00Z',count:1,person_ids:[CHILD]},return:{declared_by:ts.driverId,declared_at:'2026-10-15T16:00:00Z',count:0,person_ids:[]}},
  vehicle_household_id:t.household_id,seat_count:5,restraint_positions:1,current_vehicle_revision:3,retired:false,member_present:true,
  volunteering:'driving',license_attested:true,tier:'every_week',rest_switch:false,default_start_point:'different default',default_earliest_leave:'08:00'};
 const scopeData={scope,sunday:stored.sunday,localDate:'2026-10-16',scheduled:true,occurrenceRevision:1,numericInputVersion:2,freshAnswersFrom:null,databaseNow:t.database_now};
 const base:Row={...structuredClone(stored),occurrence_revision:1,input_version:2,occurrence_status:'scheduled',fresh_answers_from:null,timezone:'America/New_York',database_now:t.database_now,local_today:scopeData.localDate,
  context_tenant:ts.tenantId,context_actor:LEADER,isolation:'read committed',actor_role:'seats_app',login_role:'seats_app',profile_revision:3,account_state:'claimed',full_time_missionary:false,
  missionary_recorded_at:'2026-10-15T12:00:00Z',missionary_recorded_by:ts.driverId,member_active:true,membership_revision:'2',household_id:t.household_id,actual_household_revision:4,
  setup_updated_at:t.setup_updated_at,driving_vehicle_id:ts.vehicleId};
 const meta={revision:'1',source_ref:'explicit-fictional-qualified-source',qualification:'synthetic-fixture',recorded_at:'2026-10-15T15:00:00Z',effective_from:'2026-10-15T15:00:00Z',effective_to:'2026-10-19T15:00:00Z',revoked_at:null};
 const driver:Row={...meta,tenant_id:ts.tenantId,occurrence_id:ts.occurrenceId,driver_person_id:ts.driverId,history_revision:'explicit-accepted-synthetic-history-v1',occurrence_revision:1,profile_revision:3,household_revision:4,setup_updated_at:t.setup_updated_at,resting:false,served_workload:0,standing_leg_ids:[],two_cars_opt_in:false};
 const equipment:Row={...meta,vehicle_id:ts.vehicleId,physical_revision:3,restraint_positions:[{positionId:'rear-left',fits:['booster_seat']}],supported_needs:[]};
 const inventory:Row[]=stored.legs.map(leg=>({...meta,tenant_id:ts.tenantId,offer_id:OFFER,leg,vehicle_revision:3,offer_answered_at:stored.answered_at,provided_restraints:leg==='return'?['booster_seat']:[]}));
 const person:Row={...meta,person_id:CHILD,position:1,tenant_id:ts.tenantId,profile_revision:2,actual_profile_revision:2,car_seat_need:'none',household_id:t.household_id,household_revision:4,joined_on:'2020-01-01',left_on:null,restraint_state:'none',restraint_kind:null,restraint_supplied_by:null,seat_occupying_equipment:0,travel_needs:[]};
 delete person.recorded_at; // This real shared table has no recorded_at column.
 const people=[person];
 const legs:Row[]=tf.rows.map(r=>({leg:r.leg,timing_fact_id:r.fact_id,driver_kind:'driver',driver_id:ts.driverId,vehicle_kind:'vehicle',vehicle_id:ts.vehicleId,
  driver_from:r.reservation_from,driver_to:r.reservation_to,vehicle_from:r.reservation_from,vehicle_to:r.reservation_to,driver_half_open:true,vehicle_half_open:true,
  origin_place_id:r.origin_place_id,origin_place_revision:r.origin_place_revision,destination_place_id:r.destination_place_id,destination_place_revision:r.destination_place_revision,
  departure_at:r.departure_at,freshness_expires_at:r.freshness_expires_at,matrix_entries:r.matrix_entries}));
 for(const r of tf.rows)r.context_actor=LEADER;
 const consent:Row={state:'given',route:'self',recorded_by:ts.driverId,recorded_at:'2026-10-15T15:00:00Z'};
 return{tf,ts,stored,scopeData,base,driver,equipment,inventory,person,people,legs,options:{fixtureRef,authorityRef,sourceRevision:1,matrixIdentity:storedTimingIdentity}};
}
export {fixture as storedSupplementDataFixture};
