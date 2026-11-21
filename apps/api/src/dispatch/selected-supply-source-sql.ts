/** Thin selected published supply projections. Field interpretation belongs to
 * accepted D50 selected-leg DATA parser; no consent/history/prepub access here. */
export const SELECTED_SUPPLY_BASE_SQL=`WITH observed AS MATERIALIZED(SELECT clock_timestamp() AS now)
 SELECT o.tenant_id::text,o.offer_id::text,o.occurrence_id::text,o.sunday::text,o.driver_person_id::text,o.vehicle_id::text,o.status,o.source,o.phase,o.channel,
 o.answered_at::text,o.show_phone_on_day,o.household_revision,o.vehicle_revision,o.start_point,to_char(o.earliest_leave,'HH24:MI') AS earliest_leave,
 v.household_id::text AS vehicle_household_id,pv.seat_count,pv.restraint_positions,pv.revision AS current_vehicle_revision,
 (pv.retired_at IS NOT NULL OR v.retired_at IS NOT NULL) AS retired,
 s.volunteering,(s.license_attested_at IS NOT NULL) AS license_attested,
 p.revision AS profile_revision,p.account_state,p.full_time_missionary,p.missionary_recorded_at::text,p.missionary_recorded_by::text,
 ('member'=ANY(m.capabilities)) AS member_active,m.revision::text AS membership_revision,
 h.household_id::text,h.revision AS actual_household_revision,s.updated_at::text AS setup_updated_at,s.driving_vehicle_id::text,
 occ.revision AS occurrence_revision,occ.input_version,occ.status AS occurrence_status,occ.fresh_answers_from::text,t.timezone,
 (observed.now AT TIME ZONE t.timezone)::date::text AS local_today,observed.now::text AS database_now,
 current_setting('seats.tenant_id',true) AS context_tenant,current_setting('seats.actor_id',true) AS context_actor,current_setting('transaction_isolation') AS isolation,current_user AS actor_role,session_user AS login_role,
 r.route_id::text AS source_route_id,plan.plan_id::text AS source_plan_id,plan.plan_revision AS source_plan_revision,occ.publication_revision AS source_publication_revision,
 l.driver_commitment_id::text AS source_driver_commitment_id,l.vehicle_commitment_id::text AS source_vehicle_commitment_id,l.timing_fact_id::text AS source_timing_fact_id
 FROM dispatch_route r JOIN dispatch_plan plan ON plan.tenant_id=r.tenant_id AND plan.occurrence_id=r.occurrence_id AND plan.plan_id=r.plan_id
 JOIN occurrence occ ON occ.tenant_id=r.tenant_id AND occ.occurrence_id=r.occurrence_id AND occ.publication_revision=plan.plan_revision AND occ.status='scheduled'
 JOIN tenant t ON t.tenant_id=r.tenant_id
 JOIN supply_offer o ON o.tenant_id=r.tenant_id AND o.occurrence_id=r.occurrence_id AND o.offer_id=r.offer_id AND o.driver_person_id=r.driver_person_id AND o.vehicle_id=r.vehicle_id AND o.status='confirmed'
 JOIN supply_offer_leg l ON l.tenant_id=o.tenant_id AND l.offer_id=o.offer_id AND l.leg=r.direction AND l.driver_commitment_id=r.driver_commitment_id AND l.vehicle_commitment_id=r.vehicle_commitment_id
 JOIN supply_vehicle v ON v.tenant_id=o.tenant_id AND v.vehicle_id=o.vehicle_id
 JOIN supply_physical_vehicle pv ON pv.vehicle_id=v.vehicle_id
 JOIN people_profile p ON p.tenant_id=o.tenant_id AND p.person_id=o.driver_person_id
 JOIN membership m ON m.tenant_id=p.tenant_id AND m.person_id=p.person_id
 JOIN supply_driver_setup s ON s.tenant_id=p.tenant_id AND s.person_id=p.person_id
 CROSS JOIN observed
 JOIN household_member hm ON hm.tenant_id=p.tenant_id AND hm.person_id=p.person_id AND hm.left_on IS NULL AND hm.joined_on<=(observed.now AT TIME ZONE t.timezone)::date
 JOIN household h ON h.tenant_id=hm.tenant_id AND h.household_id=hm.household_id
 WHERE r.tenant_id=$1::uuid AND r.occurrence_id=$2::uuid AND r.offer_id=$3::uuid AND r.driver_person_id=$4::uuid AND r.vehicle_id=$5::uuid AND r.direction=$6
 AND r.plan_id=$7::uuid AND r.route_id=ANY($8::uuid[])`;
export const SELECTED_SUPPLY_LEG_SQL=`SELECT l.leg,l.timing_fact_id::text,
 d.resource_kind AS driver_kind,d.resource_id::text AS driver_id,v.resource_kind AS vehicle_kind,v.resource_id::text AS vehicle_id,
 lower(d.during)::text AS driver_from,upper(d.during)::text AS driver_to,lower(v.during)::text AS vehicle_from,upper(v.during)::text AS vehicle_to,
 (lower_inc(d.during) AND NOT upper_inc(d.during) AND NOT isempty(d.during)) AS driver_half_open,
 (lower_inc(v.during) AND NOT upper_inc(v.during) AND NOT isempty(v.during)) AS vehicle_half_open,
 f.origin_place_id,f.origin_place_revision,f.destination_place_id,f.destination_place_revision,f.departure_at::text,f.freshness_expires_at::text,mx.matrix_entries,
 jsonb_build_object('declared_by',l.occupancy_declared_by::text,'declared_at',l.occupancy_declared_at::text,'count',l.occupancy_declared_count,
  'person_ids',COALESCE((SELECT jsonb_agg(a.person_id::text ORDER BY a.position) FROM supply_offer_leg_ride_along a WHERE a.tenant_id=l.tenant_id AND a.offer_id=l.offer_id AND a.leg=l.leg),'[]'::jsonb)) AS declaration
 FROM supply_offer_leg l JOIN supply_offer o ON o.tenant_id=l.tenant_id AND o.offer_id=l.offer_id
 JOIN resource_commitment d ON d.tenant_id=l.tenant_id AND d.commitment_id=l.driver_commitment_id
 JOIN resource_commitment v ON v.tenant_id=l.tenant_id AND v.commitment_id=l.vehicle_commitment_id
 JOIN supply_fixture_timing_fact f ON f.tenant_id=l.tenant_id AND f.fact_id=l.timing_fact_id AND f.occurrence_id=o.occurrence_id AND f.driver_person_id=o.driver_person_id AND f.vehicle_id=o.vehicle_id AND f.leg=l.leg
 JOIN dispatch_recorded_matrix mx ON mx.tenant_id=f.tenant_id AND mx.matrix_revision=f.matrix_revision
 WHERE l.tenant_id=$1::uuid AND l.offer_id=$2::uuid AND l.leg=$3`;
