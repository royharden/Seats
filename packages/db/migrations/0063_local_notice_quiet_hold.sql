-- RD-4b (Pair 4 range 0060-0069). Requires 0014, 0019, 0061, 0062.
-- Quiet hours for the local mock notice dispatch: a notice that comes due in quiet hours is
-- held with a stored release time, and released at that time by the worker. A STOP recorded
-- during the hold cancels it. The quiet-hours rule itself (21:00-07:30 in the ward's zone,
-- which classes hold) stays in packages/sms/src/quiet.ts; SQL stores and enforces the time.
-- Every function refuses with SQLSTATE 55000 without the local/test admission marker.

ALTER TABLE public.message_intent ADD COLUMN due_at timestamptz;
ALTER TABLE public.message_intent ADD CONSTRAINT message_intent_held_due
  CHECK (state<>'held_quiet' OR due_at IS NOT NULL);
GRANT UPDATE(due_at) ON public.message_intent TO seats_publication_worker;
-- The release scan is across wards; it can see held rows only.
CREATE POLICY held_notice_due_lookup ON public.message_intent FOR SELECT TO seats_publication_worker
  USING (state='held_quiet');
-- The ward's zone, for the ward fixed by the 0014 source call.
GRANT SELECT(tenant_id,timezone) ON public.tenant TO seats_publication_worker;
CREATE POLICY publication_worker_zone ON public.tenant FOR SELECT TO seats_publication_worker
  USING (tenant_id=nullif(current_setting('seats.tenant_id',true),'')::uuid);

-- What the worker needs to decide a hold: the ward zone, the delivery class, the stored
-- state and release time, and the database clock. Zero rows = no current source or no intent.
CREATE FUNCTION public.seats_read_local_notice_schedule(p_source uuid)
RETURNS TABLE(notice_timezone text,notice_class text,notice_state text,notice_due_at timestamptz,database_now timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $schedule$
DECLARE scope jsonb; source_tenant uuid;
BEGIN
  IF NOT public.seats_local_mock_delivery_admitted() THEN
    RAISE EXCEPTION 'Local mock notice dispatch is not admitted in this database' USING ERRCODE='55000';
  END IF;
  scope := public.seats_publication_worker_source(NULL,p_source);
  IF scope IS NULL THEN RETURN; END IF;
  source_tenant := (scope->>'tenant')::uuid;
  RETURN QUERY SELECT t.timezone,m.delivery_class,m.state,m.due_at,clock_timestamp()
    FROM public.message_intent m JOIN public.tenant t ON t.tenant_id=m.tenant_id
    WHERE m.tenant_id=source_tenant AND m.source_outbox_id=p_source;
END;
$schedule$;
ALTER FUNCTION public.seats_read_local_notice_schedule(uuid) OWNER TO seats_publication_worker;
REVOKE ALL ON FUNCTION public.seats_read_local_notice_schedule(uuid) FROM PUBLIC,seats_app;
GRANT EXECUTE ON FUNCTION public.seats_read_local_notice_schedule(uuid) TO seats_worker;

-- Hold a pending, never attempted notice until p_until. The time must be ahead of the
-- database clock and at most one day away (a quiet period is 10.5 hours).
CREATE FUNCTION public.seats_hold_local_notice_quiet(p_source uuid,p_until timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $hold$
DECLARE scope jsonb; source_tenant uuid; now_at timestamptz;
BEGIN
  IF NOT public.seats_local_mock_delivery_admitted() THEN
    RAISE EXCEPTION 'Local mock notice dispatch is not admitted in this database' USING ERRCODE='55000';
  END IF;
  scope := public.seats_publication_worker_source(NULL,p_source);
  now_at := clock_timestamp();
  IF scope IS NULL OR p_until IS NULL OR p_until<=now_at OR p_until>now_at+interval '24 hours' THEN RETURN false; END IF;
  source_tenant := (scope->>'tenant')::uuid;
  UPDATE public.message_intent m SET state='held_quiet',due_at=p_until
    WHERE m.tenant_id=source_tenant AND m.source_outbox_id=p_source AND m.state='pending'
      AND NOT EXISTS (SELECT FROM public.delivery_attempt a WHERE a.tenant_id=m.tenant_id AND a.intent_id=m.intent_id);
  RETURN FOUND;
END;
$hold$;
ALTER FUNCTION public.seats_hold_local_notice_quiet(uuid,timestamptz) OWNER TO seats_publication_worker;
REVOKE ALL ON FUNCTION public.seats_hold_local_notice_quiet(uuid,timestamptz) FROM PUBLIC,seats_app;
GRANT EXECUTE ON FUNCTION public.seats_hold_local_notice_quiet(uuid,timestamptz) TO seats_worker;

-- Sources whose stored release time has arrived. Identifiers only; each one still goes
-- through the 0014 source call and the claim below before anything is sent.
CREATE FUNCTION public.seats_due_local_notices(p_limit integer)
RETURNS TABLE(due_source uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $due$
BEGIN
  IF NOT public.seats_local_mock_delivery_admitted() THEN
    RAISE EXCEPTION 'Local mock notice dispatch is not admitted in this database' USING ERRCODE='55000';
  END IF;
  IF session_user<>'seats_worker' THEN
    RAISE EXCEPTION 'held notice scan unavailable' USING ERRCODE='42501';
  END IF;
  RETURN QUERY SELECT m.source_outbox_id FROM public.message_intent m
    WHERE m.state='held_quiet' AND m.due_at<=clock_timestamp()
    ORDER BY m.due_at,m.intent_id LIMIT least(greatest(coalesce(p_limit,20),1),100);
END;
$due$;
ALTER FUNCTION public.seats_due_local_notices(integer) OWNER TO seats_publication_worker;
REVOKE ALL ON FUNCTION public.seats_due_local_notices(integer) FROM PUBLIC,seats_app;
GRANT EXECUTE ON FUNCTION public.seats_due_local_notices(integer) TO seats_worker;

-- A held notice that is due and that the claim did not take (membership ended, phone gone,
-- revision closed, source no longer current) is closed as expired_undelivered, so it is never
-- sent later and the release scan does not return it again. The worker calls this after each
-- release attempt; it changes nothing for a notice that was claimed or is not yet due.
CREATE FUNCTION public.seats_close_due_local_notice(p_source uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $close$
DECLARE source_tenant uuid;
BEGIN
  IF NOT public.seats_local_mock_delivery_admitted() THEN
    RAISE EXCEPTION 'Local mock notice dispatch is not admitted in this database' USING ERRCODE='55000';
  END IF;
  IF session_user<>'seats_worker' THEN
    RAISE EXCEPTION 'held notice close unavailable' USING ERRCODE='42501';
  END IF;
  IF p_source IS NULL OR (SELECT count(*) FROM public.domain_outbox b WHERE b.outbox_id=p_source)<>1 THEN RETURN false; END IF;
  SELECT b.tenant_id INTO source_tenant FROM public.domain_outbox b WHERE b.outbox_id=p_source;
  PERFORM pg_catalog.set_config('seats.tenant_id',source_tenant::text,true);
  UPDATE public.message_intent m SET state='expired_undelivered'
    WHERE m.tenant_id=source_tenant AND m.source_outbox_id=p_source AND m.state='held_quiet'
      AND m.due_at<=clock_timestamp()
      AND NOT EXISTS (SELECT FROM public.delivery_attempt a WHERE a.tenant_id=m.tenant_id AND a.intent_id=m.intent_id);
  RETURN FOUND;
END;
$close$;
ALTER FUNCTION public.seats_close_due_local_notice(uuid) OWNER TO seats_publication_worker;
REVOKE ALL ON FUNCTION public.seats_close_due_local_notice(uuid) FROM PUBLIC,seats_app;
GRANT EXECUTE ON FUNCTION public.seats_close_due_local_notice(uuid) TO seats_worker;

-- The 0062 claim, with the hold. Changes from 0062, nothing else:
--   1. a held notice is claimable only once its stored release time has arrived, and the
--      claim returns it to pending (due_at stays as the record of the hold);
--   2. a held notice whose recipient has stopped texts becomes suppressed_opt_out, and one
--      without current consent for any other reason becomes suppressed_no_consent.
CREATE OR REPLACE FUNCTION public.seats_claim_local_notice_dispatch(p_source uuid,p_attempt uuid)
RETURNS TABLE(notice_tenant_id uuid,notice_intent_id uuid,notice_recipient_id uuid,notice_audience text,
  notice_destination text,notice_template text,notice_template_version integer,notice_locale text,notice_params jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $claim$
DECLARE
  scope jsonb; source_tenant uuid; recipient uuid;
  i public.message_intent%ROWTYPE; c public.contact_point%ROWTYPE; contact_ties integer;
BEGIN
  IF NOT public.seats_local_mock_delivery_admitted() THEN
    RAISE EXCEPTION 'Local mock notice dispatch is not admitted in this database' USING ERRCODE='55000';
  END IF;
  scope := public.seats_publication_worker_source(NULL,p_source);
  IF scope IS NULL OR p_attempt IS NULL OR (scope->>'source')::uuid IS DISTINCT FROM p_source THEN RETURN; END IF;
  source_tenant := (scope->>'tenant')::uuid;
  recipient := (scope->>'recipient')::uuid;
  IF source_tenant IS NULL OR recipient IS NULL
     OR NOT public.seats_publication_revision_open(source_tenant,p_source) THEN RETURN; END IF;
  SELECT m.* INTO i FROM public.message_intent m
    WHERE m.tenant_id=source_tenant AND m.source_outbox_id=p_source FOR UPDATE;
  IF NOT FOUND OR i.state NOT IN ('pending','held_quiet')
     OR (i.state='held_quiet' AND (i.due_at IS NULL OR i.due_at>clock_timestamp()))
     OR i.recipient_person_id IS DISTINCT FROM recipient
     OR NOT EXISTS (SELECT FROM public.publication_enqueue_receipt r
                    WHERE r.tenant_id=source_tenant AND r.intent_id=i.intent_id)
     OR EXISTS (SELECT FROM public.delivery_attempt a
                WHERE a.tenant_id=source_tenant AND a.intent_id=i.intent_id) THEN RETURN; END IF;
  -- Same single-current-phone selection as 0015 recipient facts.
  PERFORM 1 FROM public.contact_point x WHERE x.tenant_id=source_tenant AND x.person_id=recipient
    AND x.kind='phone' AND x.state IN ('verified','unverified') ORDER BY x.contact_id FOR SHARE;
  SELECT x.* INTO c FROM public.contact_point x WHERE x.tenant_id=source_tenant AND x.person_id=recipient
    AND x.kind='phone' AND x.state IN ('verified','unverified')
    ORDER BY (x.state='verified') DESC,x.sign_in DESC,x.created_at DESC LIMIT 1;
  IF c.contact_id IS NULL THEN RETURN; END IF;
  SELECT count(*) INTO contact_ties FROM public.contact_point x WHERE x.tenant_id=source_tenant AND x.person_id=recipient
    AND x.kind='phone' AND x.state IN ('verified','unverified') AND (x.state='verified')=(c.state='verified')
    AND x.sign_in=c.sign_in AND x.created_at=c.created_at;
  IF contact_ties<>1 OR c.value !~ '^\+[1-9][0-9]{6,14}$' THEN RETURN; END IF;
  -- A stop or dispute recorded before this instant withholds the notice.
  PERFORM 1 FROM public.text_consent x WHERE x.tenant_id=source_tenant AND x.person_id=recipient
    AND x.phone=c.value AND x.state='given' FOR SHARE;
  IF NOT FOUND THEN
    IF i.state='held_quiet' THEN
      UPDATE public.message_intent m SET state=CASE WHEN EXISTS (SELECT FROM public.text_consent x
          WHERE x.tenant_id=source_tenant AND x.person_id=recipient AND x.phone=c.value AND x.state='stopped')
          THEN 'suppressed_opt_out' ELSE 'suppressed_no_consent' END
        WHERE m.tenant_id=source_tenant AND m.intent_id=i.intent_id AND m.state='held_quiet';
    END IF;
    RETURN;
  END IF;
  IF i.state='held_quiet' THEN
    UPDATE public.message_intent m SET state='pending'
      WHERE m.tenant_id=source_tenant AND m.intent_id=i.intent_id AND m.state='held_quiet';
  END IF;
  INSERT INTO public.delivery_attempt(tenant_id,attempt_id,intent_id,client_ref,state)
    VALUES(source_tenant,p_attempt,i.intent_id,p_attempt::text,'claimed');
  RETURN QUERY SELECT source_tenant,i.intent_id,recipient,scope->>'audience',c.value,
    i.template_id,i.template_version,i.pinned_locale,i.params;
END;
$claim$;
