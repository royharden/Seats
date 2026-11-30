-- WP-06 final states (Pair 4 range 0060-0069). Requires 0014, 0019, 0062.
-- A publication notice whose claim succeeded but that the worker cannot send (the catalogue
-- refuses to render it, for example a given name with a digit, or its destination is not a
-- fictional number) is ended in the claim transaction instead of failing the job, which pg-boss
-- would retry for ever. The attempt becomes not_submitted and the intent expired_undelivered;
-- the one-attempt index (0062) keeps it from ever being claimed again.
-- Refuses with SQLSTATE 55000 without the local/test admission marker, like 0062.

CREATE FUNCTION public.seats_end_unsendable_local_notice(p_source uuid, p_attempt uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $ending$
DECLARE scope jsonb; source_tenant uuid; ended_intent uuid;
BEGIN
  IF NOT public.seats_local_mock_delivery_admitted() THEN
    RAISE EXCEPTION 'Local mock notice dispatch is not admitted in this database' USING ERRCODE = '55000';
  END IF;
  scope := public.seats_publication_worker_source(NULL, p_source);
  IF scope IS NULL OR p_attempt IS NULL OR (scope->>'source')::uuid IS DISTINCT FROM p_source THEN RETURN false; END IF;
  source_tenant := (scope->>'tenant')::uuid;
  -- Only a claimed attempt with no stored witness: nothing has been or can be submitted for it.
  UPDATE public.delivery_attempt a SET state = 'not_submitted'
    FROM public.message_intent m
    WHERE a.tenant_id = source_tenant AND a.attempt_id = p_attempt AND a.state = 'claimed' AND a.request_witness IS NULL
      AND m.tenant_id = a.tenant_id AND m.intent_id = a.intent_id AND m.source_outbox_id = p_source
    RETURNING a.intent_id INTO ended_intent;
  IF ended_intent IS NULL THEN RETURN false; END IF;
  UPDATE public.message_intent m SET state = 'expired_undelivered'
    WHERE m.tenant_id = source_tenant AND m.intent_id = ended_intent AND m.state = 'pending';
  RETURN FOUND;
END;
$ending$;
ALTER FUNCTION public.seats_end_unsendable_local_notice(uuid,uuid) OWNER TO seats_publication_worker;
REVOKE ALL ON FUNCTION public.seats_end_unsendable_local_notice(uuid,uuid) FROM PUBLIC,seats_app;
GRANT EXECUTE ON FUNCTION public.seats_end_unsendable_local_notice(uuid,uuid) TO seats_worker;
