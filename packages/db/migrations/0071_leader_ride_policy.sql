-- Record the policy editions submitted by a signed-in leader on a local stack.
-- Existing fixture receipts are superseded only by this explicit decision.
CREATE FUNCTION public.seats_local_accept_ride_policy(p_user uuid, p_digest text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  p_content jsonb;
  ward uuid := nullif(current_setting('seats.tenant_id', true), '')::uuid;
  actor uuid := nullif(current_setting('seats.actor_id', true), '')::uuid;
BEGIN
  IF NOT public.seats_local_mock_delivery_admitted() OR session_user <> 'seats_app' THEN RETURN false; END IF;
  PERFORM 1 FROM public.membership m JOIN public.person_auth_link l USING (person_id)
    WHERE m.tenant_id=ward AND m.person_id=actor AND m.capabilities @> ARRAY['member','super-leader']::text[]
      AND l.auth_user_id=p_user AND l.revoked_at IS NULL FOR SHARE OF m,l;
  IF NOT FOUND THEN RETURN false; END IF;
  CASE p_digest
    WHEN '8d4ba03372ac5320aea0a12f16b6b0e286499de2932068d670708dbed2f2fe5e' THEN
      p_content := $edition${"policy_id":"seats.ride-together","version":2,"predecessor_digest":"e53298bc60ffb4fefd5af3d526a7e87ad47b279c980eddc1055c574cc9bdba38","minimum_driver_age":18,"license_attestation_required":true,"missionary_driving":false,"rules":"per person, every segment: own recorded child or explicit adult spouse accompanied; same-sex adult passes; opposite-sex adult needs another occupant 13+; unrelated minor passes with another actual adult, else under 9 denied, 9-12 needs a non-driver occupant 13+, then composition (mixed, 2+ same sex as driver, 3+ opposite) or the recorded-own-child exception; no leader override","source_refs":["product/stories/BL-028.v1.md","Seats-Bts/docs/specs/build-contract/02-policy-matching.md#policy-successor-2","docs/decisions/ADR-0004-policy-and-matching-order.md"],"source_decision_dates":["2026-10-01","2026-10-05","2026-10-09"]}$edition$::jsonb;
    WHEN 'f7aae59836322f9ea8e37a8f79fa766ec7cefd234d5e8e1122754ca375085243' THEN
      p_content := '{"policy_id":"seats.assignment-contact","version":1,"post_last_promised_leg_ms":10800000}'::jsonb;
    ELSE RETURN false;
  END CASE;
  INSERT INTO public.dispatch_policy_acceptance AS a
    (tenant_id,policy_digest,policy_content,accepted_by,accepted_at,acceptance_authority_ref)
    VALUES (ward,p_digest,p_content,p_user,date_trunc('milliseconds',clock_timestamp()),'leader-web-policy-v1')
    ON CONFLICT (tenant_id,policy_digest) DO UPDATE SET accepted_by=excluded.accepted_by,
      accepted_at=excluded.accepted_at, acceptance_authority_ref=excluded.acceptance_authority_ref
    WHERE a.policy_content=excluded.policy_content AND a.acceptance_authority_ref='local-compose-stack-authority-v1';
  RETURN EXISTS (SELECT 1 FROM public.dispatch_policy_acceptance WHERE tenant_id=ward AND policy_digest=p_digest
    AND policy_content=p_content AND acceptance_authority_ref='leader-web-policy-v1');
END $fn$;
REVOKE ALL ON FUNCTION public.seats_local_accept_ride_policy(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.seats_local_accept_ride_policy(uuid,text) TO seats_app;

CREATE OR REPLACE FUNCTION public.seats_local_compose_provision_offer_facts(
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

  IF NOT EXISTS (SELECT 1 FROM public.dispatch_policy_acceptance
    WHERE tenant_id=v_tenant AND policy_digest=p_policy_digest AND policy_content=p_policy_content
      AND acceptance_authority_ref='leader-web-policy-v1') THEN RETURN 0; END IF;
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
      'local-compose-timing-v2', p_fixture_ref, p_authority_ref, 'synthetic-fixture',
      -- Five minutes on either side of pickup fits the synthetic 15-minute ride to the venue.
      300000, 300000, 3600000, v_now - interval '1 day', v_now + interval '30 days')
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

-- Hold current relationship evidence for the selected active request and offer.
CREATE OR REPLACE FUNCTION public.dispatch_verify_fixture_pair() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public SET row_security = off AS $$
DECLARE
  observed timestamptz;
  canonical_guardians uuid[];
  canonical_blocks uuid[];
  canonical_spouses boolean;
  witness public.dispatch_fixture_pair_witness%ROWTYPE;
BEGIN
  IF NEW.tenant_id::text IS DISTINCT FROM current_setting('seats.tenant_id',true) THEN RAISE EXCEPTION 'foreign fixture ward'; END IF;
  -- Same lock order as publication. The provisioning entry must acquire both locks
  -- in separate commands before inserting, so its source observations follow waits.
  PERFORM 1 FROM public.occurrence WHERE tenant_id=NEW.tenant_id AND occurrence_id=NEW.occurrence_id FOR UPDATE;
  PERFORM pg_advisory_xact_lock(hashtextextended('seats:fixture-graph:' || NEW.tenant_id::text,0));
  SELECT w.* INTO STRICT witness FROM public.dispatch_fixture_pair_witness w
    WHERE (w.tenant_id,w.occurrence_id,w.coverage_id)=(NEW.tenant_id,NEW.occurrence_id,NEW.coverage_id);
  IF to_jsonb(jsonb_populate_record(NULL::public.dispatch_first_sunday_coverage,to_jsonb(witness))) IS DISTINCT FROM to_jsonb(NEW)
    THEN RAISE EXCEPTION 'fixture selection mismatch'; END IF;
  observed := clock_timestamp();
  IF current_setting('transaction_isolation') <> 'read committed'
    OR NEW.revoked_at IS NOT NULL OR NOT (NEW.effective_from <= observed AND observed < NEW.effective_until)
    OR NOT EXISTS (SELECT 1 FROM public.dispatch_publication_producer_configuration pc
      WHERE (pc.tenant_id,pc.occurrence_id,pc.configuration_revision)=(NEW.tenant_id,NEW.occurrence_id,witness.configuration_revision)
      AND pc.xmin::text=(txid_current()%4294967296)::text AND pc.qualification='synthetic-fixture'
      AND (pc.source_input_version,pc.fixture_ref,pc.source_authority_ref,pc.source_revision)=
          (NEW.input_version,NEW.fixture_ref,NEW.authority_ref,NEW.source_revision)
      AND pc.effective_from<=observed AND observed<pc.effective_to)
    OR NOT EXISTS (SELECT 1 FROM public.dispatch_fixture_graph_epoch e WHERE e.tenant_id=NEW.tenant_id AND e.revision=NEW.graph_revision)
    OR NOT EXISTS (SELECT 1 FROM public.occurrence o
      JOIN public.ride_request q ON (q.tenant_id,q.occurrence_id)=(o.tenant_id,o.occurrence_id)
      JOIN public.supply_offer f ON (f.tenant_id,f.occurrence_id)=(o.tenant_id,o.occurrence_id)
      WHERE (o.tenant_id,o.occurrence_id)=(NEW.tenant_id,NEW.occurrence_id) AND (o.kind='sunday' OR (o.kind='one_off' AND public.seats_local_mock_delivery_admitted()
        AND EXISTS (SELECT 1 FROM public.one_off_event e JOIN public.one_off_event_revision h USING (tenant_id,occurrence_id)
          WHERE e.tenant_id=o.tenant_id AND e.occurrence_id=o.occurrence_id AND h.revision=o.revision
            AND h.status='scheduled' AND h.preview_digest=e.preview_digest AND clock_timestamp()<e.publish_at)))
      AND o.status='scheduled' AND o.publication_revision=0 AND o.input_version=NEW.input_version
      AND q.request_id=NEW.request_id AND q.requested_by=NEW.rider_id AND f.offer_id=NEW.offer_id
      AND f.driver_person_id=NEW.driver_id AND f.status='confirmed'
      AND ARRAY(SELECT rp.person_id FROM public.request_person rp WHERE rp.tenant_id=q.tenant_id AND rp.request_id=q.request_id)=ARRAY[NEW.rider_id]
      AND ARRAY(SELECT fl.leg::text FROM public.supply_offer_leg fl WHERE fl.tenant_id=f.tenant_id AND fl.offer_id=f.offer_id)=ARRAY['outbound']
      AND NOT EXISTS (SELECT FROM public.ride_request x WHERE (x.tenant_id,x.occurrence_id)=(o.tenant_id,o.occurrence_id) AND x.request_id<>q.request_id
        AND EXISTS (SELECT FROM public.request_leg l WHERE l.tenant_id=x.tenant_id AND l.request_id=x.request_id
          AND l.intent='required' AND l.state<>'cancelled'))
      AND NOT EXISTS (SELECT FROM public.request_rider_leg x WHERE (x.tenant_id,x.occurrence_id)=(o.tenant_id,o.occurrence_id) AND x.active AND x.person_id<>NEW.rider_id)
      AND NOT EXISTS (SELECT FROM public.supply_offer x WHERE (x.tenant_id,x.occurrence_id)=(o.tenant_id,o.occurrence_id) AND x.status='confirmed' AND x.offer_id<>f.offer_id)
      AND NOT EXISTS (SELECT FROM public.supply_ride_along x WHERE x.tenant_id=f.tenant_id AND x.offer_id=f.offer_id)
      AND NOT EXISTS (SELECT FROM public.supply_offer_leg_ride_along x WHERE x.tenant_id=f.tenant_id AND x.offer_id=f.offer_id)
      AND (NEW.contact_decision='withheld' OR EXISTS (SELECT FROM public.contact_point cp
        WHERE (cp.tenant_id,cp.person_id,cp.contact_id)=(NEW.tenant_id,NEW.rider_id,NEW.contact_id)
          AND cp.kind='phone' AND cp.state='verified' AND cp.retired_at IS NULL))
      AND (SELECT count(*) FROM public.people_profile p WHERE p.tenant_id=o.tenant_id AND p.person_id IN (NEW.rider_id,NEW.driver_id)
        AND p.account_state='claimed' AND extract(year FROM age(o.local_date,p.birth_date)) >= 18)=2)
    THEN RAISE EXCEPTION 'fixture pair unavailable'; END IF;

  SELECT ARRAY(SELECT g.link_id FROM public.guardian_link g WHERE g.tenant_id=NEW.tenant_id
    AND g.adult_id IN (NEW.rider_id,NEW.driver_id) AND g.minor_id IN (NEW.rider_id,NEW.driver_id) AND g.state='accepted' AND g.ended_at IS NULL
    ORDER BY g.link_id) INTO canonical_guardians;
  SELECT EXISTS(SELECT 1 FROM public.spouse_pair s WHERE s.tenant_id=NEW.tenant_id
    AND s.left_person_id IN (NEW.rider_id,NEW.driver_id) AND s.right_person_id IN (NEW.rider_id,NEW.driver_id)) INTO canonical_spouses;
  IF EXISTS(SELECT 1 FROM public.spouse_pair s WHERE s.tenant_id=NEW.tenant_id AND s.left_person_id IN (NEW.rider_id,NEW.driver_id)
      AND s.right_person_id IN (NEW.rider_id,NEW.driver_id) AND s.confirmed_at>observed)
    OR EXISTS(SELECT 1 FROM public.guardian_link g WHERE g.tenant_id=NEW.tenant_id AND g.adult_id IN (NEW.rider_id,NEW.driver_id)
      AND g.minor_id IN (NEW.rider_id,NEW.driver_id) AND g.state='accepted' AND g.ended_at IS NULL
      AND (g.accepted_at IS NULL OR g.accepted_at>observed))
    OR EXISTS(SELECT 1 FROM public.person_block b WHERE b.tenant_id=NEW.tenant_id AND b.revoked_at IS NULL
      AND (SELECT count(DISTINCT e.side) FROM public.person_block_endpoint e
        WHERE (e.tenant_id,e.block_id)=(b.tenant_id,b.block_id))<>2)
    THEN RAISE EXCEPTION 'incomplete fixture source'; END IF;
  SELECT ARRAY(SELECT b.block_id FROM public.person_block b WHERE b.tenant_id=NEW.tenant_id AND b.revoked_at IS NULL
    AND EXISTS(SELECT 1 FROM public.person_block_endpoint l JOIN public.person_block_endpoint r USING (tenant_id,block_id)
      WHERE (l.tenant_id,l.block_id)=(b.tenant_id,b.block_id) AND l.side='left' AND r.side='right'
      AND l.person_id IN (NEW.rider_id,NEW.driver_id) AND r.person_id IN (NEW.rider_id,NEW.driver_id)) ORDER BY b.block_id) INTO canonical_blocks;
  IF (witness.guardian_ids,witness.spouses,witness.block_ids) IS DISTINCT FROM
     (canonical_guardians,canonical_spouses,canonical_blocks) THEN RAISE EXCEPTION 'fixture evidence mismatch'; END IF;

  RETURN NEW;
END $$;
