-- The publisher normalizes timing after routes and stops exist, inside the transaction that creates the plan.
-- Restrict its column privilege to filling a complete new assignment once on the authenticated leader's plan.
CREATE FUNCTION public.seats_guard_publication_assignment_timing() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $guard$
BEGIN
  -- Same deployment marker as seats_local_mock_delivery_admitted, whose EXECUTE privilege
  -- belongs to the publication worker. The application cannot create or alter roles.
  IF NEW.timing_qualification IS DISTINCT FROM 'synthetic-fixture'
    OR NOT EXISTS (SELECT FROM pg_catalog.pg_roles marker WHERE marker.rolname='seats_local_mock_delivery'
      AND NOT marker.rolcanlogin AND NOT marker.rolsuper AND NOT marker.rolbypassrls AND NOT marker.rolcreaterole)
    OR NOT OLD.active OR OLD.timing_revoked_at IS NOT NULL
    OR NOT (ROW(OLD.stop_position, OLD.timing_departure_at, OLD.promised_pickup_offset_minutes,
      OLD.promised_dropoff_offset_minutes, OLD.ready_from_at, OLD.ready_until_at, OLD.promised_leg_end_at,
      OLD.timing_timezone, OLD.timing_fact_id, OLD.timing_source_revision, OLD.timing_matrix_revision,
      OLD.timing_matrix_digest, OLD.timing_effective_config_revision, OLD.timing_policy_revision,
      OLD.timing_policy_source_ref, OLD.timing_qualification, OLD.timing_projection_revision) IS NULL)
    OR NOT (ROW(NEW.stop_position, NEW.timing_departure_at, NEW.promised_pickup_offset_minutes,
      NEW.promised_dropoff_offset_minutes, NEW.ready_from_at, NEW.ready_until_at, NEW.promised_leg_end_at,
      NEW.timing_timezone, NEW.timing_fact_id, NEW.timing_source_revision, NEW.timing_matrix_revision,
      NEW.timing_matrix_digest, NEW.timing_effective_config_revision, NEW.timing_policy_revision,
      NEW.timing_policy_source_ref, NEW.timing_qualification, NEW.timing_projection_revision) IS NOT NULL)
    OR NOT EXISTS (
      SELECT FROM public.dispatch_route r
      JOIN public.dispatch_plan p USING (tenant_id, occurrence_id, plan_id)
      JOIN public.occurrence o ON o.tenant_id=p.tenant_id AND o.occurrence_id=p.occurrence_id
        AND o.publication_revision=p.plan_revision AND o.status='scheduled'
      JOIN public.membership m ON m.tenant_id=p.tenant_id AND m.person_id=p.published_by
        AND m.capabilities @> ARRAY['member','super-leader']::text[]
      JOIN public.supply_offer_leg l ON l.tenant_id=r.tenant_id AND l.offer_id=r.offer_id
        AND l.leg=r.direction AND l.timing_fact_id=NEW.timing_fact_id
      JOIN public.supply_fixture_timing_fact f ON f.tenant_id=l.tenant_id AND f.fact_id=l.timing_fact_id
        AND f.occurrence_id=o.occurrence_id AND f.occurrence_revision=o.revision
        AND f.driver_person_id=r.driver_person_id AND f.vehicle_id=r.vehicle_id
        AND f.source_revision=NEW.timing_source_revision AND f.matrix_revision=NEW.timing_matrix_revision
        AND f.matrix_digest=NEW.timing_matrix_digest AND f.effective_config_revision=NEW.timing_effective_config_revision
      WHERE r.tenant_id=OLD.tenant_id AND r.occurrence_id=OLD.occurrence_id
        AND r.route_id=OLD.route_id AND r.direction=OLD.direction
        AND p.tenant_id::text=current_setting('seats.tenant_id',true)
        AND p.published_by::text=current_setting('seats.actor_id',true)
        AND p.xmin=pg_current_xact_id()::xid AND OLD.xmin=pg_current_xact_id()::xid
    )
  THEN
    RAISE EXCEPTION 'Assignment timing is unavailable for this publication' USING ERRCODE='42501';
  END IF;
  RETURN NEW;
END
$guard$;
REVOKE ALL ON FUNCTION public.seats_guard_publication_assignment_timing() FROM PUBLIC;
CREATE TRIGGER seats_publication_assignment_timing_once
  BEFORE UPDATE OF stop_position, timing_departure_at, promised_pickup_offset_minutes, promised_dropoff_offset_minutes,
      ready_from_at, ready_until_at, promised_leg_end_at, timing_timezone, timing_fact_id,
      timing_source_revision, timing_matrix_revision, timing_matrix_digest, timing_effective_config_revision,
      timing_policy_revision, timing_policy_source_ref, timing_qualification, timing_projection_revision
  ON public.dispatch_assignment_leg FOR EACH ROW
  EXECUTE FUNCTION public.seats_guard_publication_assignment_timing();
GRANT UPDATE (stop_position, timing_departure_at, promised_pickup_offset_minutes, promised_dropoff_offset_minutes,
      ready_from_at, ready_until_at, promised_leg_end_at, timing_timezone, timing_fact_id,
      timing_source_revision, timing_matrix_revision, timing_matrix_digest, timing_effective_config_revision,
      timing_policy_revision, timing_policy_source_ref, timing_qualification, timing_projection_revision) ON public.dispatch_assignment_leg TO seats_app;
