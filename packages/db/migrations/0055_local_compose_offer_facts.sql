-- RD-3 (21 Nov 2026). Local/test stacks only: when a driver saves an offer, the API's local compose
-- profile calls this function in the offer transaction so the stored rows the timing read joins
-- exist (policy acceptance, recorded matrix, planning context, one timing fact per offered leg).
-- Every row is labelled synthetic. Production never has the seats_local_mock_delivery marker role
-- (0061: packages/db/src/migrate.ts creates it only under SEATS_ENV local/test), so there this
-- function raises 55000 and writes nothing.
--
-- The ward and the driver are taken from the transaction's own context settings, never from
-- parameters. The vehicle must be that driver's current driving vehicle in that ward.
CREATE FUNCTION public.seats_local_compose_provision_offer_facts(
  p_occurrence uuid, p_vehicle uuid, p_legs text[], p_start_point text, p_earliest_leave time,
  p_fixture_ref text, p_authority_ref text, p_source_revision integer,
  p_policy_digest text, p_policy_content jsonb,
  p_config_revision text, p_effective_config_revision text,
  p_matrix_revision text, p_matrix_digest text, p_matrix_profile text, p_matrix_entries jsonb,
  p_origin_place text, p_venue_place text, p_place_revision integer,
  p_outbound_departure timestamptz, p_return_departure timestamptz,
  p_approach_minutes double precision, p_trip_minutes double precision,
  p_return_minutes double precision, p_buffer_minutes double precision)
RETURNS integer LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $body$
DECLARE
  v_tenant uuid := NULLIF(current_setting('seats.tenant_id', true), '')::uuid;
  v_driver uuid := NULLIF(current_setting('seats.actor_id', true), '')::uuid;
  v_now timestamptz := date_trunc('milliseconds', clock_timestamp());
  v_user uuid; v_revision integer; v_input integer;
  v_household uuid; v_household_revision integer; v_vehicle_revision integer; v_setup timestamptz;
  v_leg text; v_departure timestamptz; v_written integer := 0;
BEGIN
  IF NOT public.seats_local_mock_delivery_admitted() THEN
    RAISE EXCEPTION 'local compose offer facts are unavailable' USING ERRCODE = '55000';
  END IF;
  IF v_tenant IS NULL OR v_driver IS NULL OR p_legs IS NULL OR cardinality(p_legs) NOT BETWEEN 1 AND 2
    OR NOT p_legs <@ ARRAY['outbound','return'] THEN
    RAISE EXCEPTION 'local compose offer facts need a member context and legs' USING ERRCODE = '22023';
  END IF;
  SELECT o.revision, o.input_version INTO v_revision, v_input FROM public.occurrence o
    WHERE o.tenant_id = v_tenant AND o.occurrence_id = p_occurrence AND o.status = 'scheduled' AND o.kind = 'sunday';
  SELECT s.updated_at, v.household_id, h.revision, pv.revision
    INTO v_setup, v_household, v_household_revision, v_vehicle_revision
    FROM public.supply_driver_setup s
    JOIN public.membership m ON m.tenant_id = s.tenant_id AND m.person_id = s.person_id AND 'member' = ANY(m.capabilities)
    JOIN public.supply_vehicle v ON v.tenant_id = s.tenant_id AND v.vehicle_id = s.driving_vehicle_id AND v.retired_at IS NULL
    JOIN public.supply_physical_vehicle pv ON pv.vehicle_id = v.vehicle_id AND pv.retired_at IS NULL
    JOIN public.household h ON h.tenant_id = v.tenant_id AND h.household_id = v.household_id
    WHERE s.tenant_id = v_tenant AND s.person_id = v_driver AND s.driving_vehicle_id = p_vehicle;
  SELECT l.auth_user_id INTO v_user FROM public.person_auth_link l
    WHERE l.person_id = v_driver AND l.revoked_at IS NULL ORDER BY l.linked_at LIMIT 1;
  IF v_revision IS NULL OR v_household IS NULL OR v_user IS NULL THEN
    RETURN 0; -- not this driver's vehicle, or not a scheduled Sunday of this ward: write nothing
  END IF;

  INSERT INTO public.dispatch_policy_acceptance (tenant_id, policy_digest, policy_content, accepted_by, accepted_at, acceptance_authority_ref)
    VALUES (v_tenant, p_policy_digest, p_policy_content, v_user, v_now, p_authority_ref)
    ON CONFLICT (tenant_id, policy_digest) DO NOTHING;
  INSERT INTO public.dispatch_recorded_matrix (tenant_id, matrix_revision, matrix_digest, source_authority_ref,
      venue_place_id, venue_place_revision, matrix_profile, matrix_entries, matrix_provenance)
    VALUES (v_tenant, p_matrix_revision, p_matrix_digest, p_authority_ref, p_venue_place, p_place_revision,
      p_matrix_profile, p_matrix_entries, 'synthetic_external_estimate')
    ON CONFLICT (tenant_id, matrix_revision) DO NOTHING;
  INSERT INTO public.dispatch_planning_context (tenant_id, occurrence_id, source_input_version, config_revision,
      config_authority_ref, policy_digest, held, event_publish_before, matrix_revision, detour_threshold_minutes,
      max_parties_per_route, enumeration_budget, compute_budget_ms, seed,
      timing_policy_revision, timing_policy_source_ref, timing_policy_authority_ref, timing_policy_qualification,
      timing_ready_before_ms, timing_ready_after_ms, timing_validity_grace_ms, timing_effective_from, timing_effective_to)
    VALUES (v_tenant, p_occurrence, v_input, p_config_revision, p_authority_ref, p_policy_digest, false, NULL,
      p_matrix_revision, 15, 4, 10000, 2000, 1,
      'local-compose-timing-v1', p_fixture_ref, p_authority_ref, 'synthetic-fixture',
      86400000, 3600000, 3600000, v_now - interval '1 day', v_now + interval '30 days')
    ON CONFLICT (tenant_id, occurrence_id) DO NOTHING;

  -- One fact per offered leg for this driver and vehicle; a changed start point or time replaces it.
  DELETE FROM public.supply_fixture_timing_fact f
    WHERE f.tenant_id = v_tenant AND f.occurrence_id = p_occurrence AND f.driver_person_id = v_driver
      AND f.vehicle_id = p_vehicle AND f.fixture_ref = p_fixture_ref AND f.source_revision = p_source_revision
      AND (NOT f.leg = ANY(p_legs) OR f.start_point <> p_start_point OR f.earliest_leave <> p_earliest_leave
        OR f.vehicle_revision <> v_vehicle_revision OR f.household_revision <> v_household_revision
        OR f.setup_updated_at <> v_setup OR f.occurrence_revision <> v_revision OR f.freshness_expires_at <= v_now);
  FOREACH v_leg IN ARRAY p_legs LOOP
    v_departure := CASE v_leg WHEN 'outbound' THEN p_outbound_departure ELSE p_return_departure END;
    INSERT INTO public.supply_fixture_timing_fact (tenant_id, fact_id, fixture_ref, authority_ref, source_revision,
        occurrence_id, occurrence_revision, source_input_version, config_revision, config_authority_ref,
        effective_config_revision, matrix_revision, matrix_digest, matrix_source_authority_ref,
        driver_person_id, vehicle_id, vehicle_revision, household_id, household_revision, setup_updated_at,
        leg, start_point, earliest_leave, origin_place_id, origin_place_revision, destination_place_id,
        destination_place_revision, departure_at, reservation_from, reservation_to,
        approach_minutes, return_minutes, buffer_minutes, provenance_kind, provenance_ref, persistence_allowed,
        generated_at, freshness_expires_at)
      SELECT v_tenant, gen_random_uuid(), p_fixture_ref, p_authority_ref, p_source_revision,
        p_occurrence, v_revision, c.source_input_version, c.config_revision, c.config_authority_ref,
        p_effective_config_revision, c.matrix_revision, p_matrix_digest, p_authority_ref,
        v_driver, p_vehicle, v_vehicle_revision, v_household, v_household_revision, v_setup,
        v_leg, p_start_point, p_earliest_leave,
        CASE v_leg WHEN 'outbound' THEN p_origin_place ELSE p_venue_place END, p_place_revision,
        CASE v_leg WHEN 'outbound' THEN p_venue_place ELSE p_origin_place END, p_place_revision,
        v_departure, v_departure - p_approach_minutes * interval '1 minute',
        v_departure + (p_trip_minutes + p_return_minutes + p_buffer_minutes) * interval '1 minute',
        p_approach_minutes, p_return_minutes, p_buffer_minutes, 'synthetic_fixture', 'local-compose-offer', true,
        v_now, v_now + interval '7 days'
      FROM public.dispatch_planning_context c
      WHERE c.tenant_id = v_tenant AND c.occurrence_id = p_occurrence
        AND c.config_revision = p_config_revision AND c.matrix_revision = p_matrix_revision
      ON CONFLICT (tenant_id, fixture_ref, source_revision, occurrence_id, driver_person_id, vehicle_id, leg) DO NOTHING;
    IF FOUND THEN v_written := v_written + 1; END IF;
  END LOOP;
  RETURN v_written;
END $body$;
REVOKE ALL ON FUNCTION public.seats_local_compose_provision_offer_facts(uuid, uuid, text[], text, time, text, text, integer,
  text, jsonb, text, text, text, text, text, jsonb, text, text, integer, timestamptz, timestamptz,
  double precision, double precision, double precision, double precision) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.seats_local_compose_provision_offer_facts(uuid, uuid, text[], text, time, text, text, integer,
  text, jsonb, text, text, text, text, text, jsonb, text, text, integer, timestamptz, timestamptz,
  double precision, double precision, double precision, double precision) TO seats_app;
