-- P2: let a configured real text provider (SMS_PROVIDER=twilio) record what it did.
-- Nothing here sends or permits a send. The claim functions (0062, 0072) still decide that,
-- and every function below still requires the local/test admission marker.

-- 0062's outcome function takes the sink's uuid receipt. A provider message SID is text
-- (SM or MM followed by 32 hex characters), so it gets its own entry point with the same
-- checks and effects. The SID is stored in delivery_attempt.provider_sid, which is what a
-- provider status callback matches on. The uuid function is unchanged and stays the sink's.
CREATE FUNCTION public.seats_record_local_notice_provider_outcome(p_source uuid,p_attempt uuid,p_sid text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $record$
DECLARE source_tenant uuid; recorded_intent uuid;
BEGIN
  IF NOT public.seats_local_mock_delivery_admitted() THEN
    RAISE EXCEPTION 'Local mock notice dispatch is not admitted in this database' USING ERRCODE='55000';
  END IF;
  PERFORM public.seats_publication_worker_source(NULL,p_source);
  IF p_source IS NULL OR p_attempt IS NULL OR p_sid IS NULL OR p_sid !~ '^(SM|MM)[0-9a-fA-F]{32}$'
     OR (SELECT count(*) FROM public.domain_outbox b WHERE b.outbox_id=p_source)<>1 THEN RETURN false; END IF;
  SELECT b.tenant_id INTO source_tenant FROM public.domain_outbox b WHERE b.outbox_id=p_source;
  PERFORM pg_catalog.set_config('seats.tenant_id',source_tenant::text,true);
  UPDATE public.delivery_attempt a
    SET state='provider_accepted',provider_sid=p_sid
    FROM public.message_intent m
    WHERE a.tenant_id=source_tenant AND a.attempt_id=p_attempt AND a.state='claimed'
      AND a.request_witness IS NOT NULL
      AND m.tenant_id=a.tenant_id AND m.intent_id=a.intent_id AND m.source_outbox_id=p_source
    RETURNING a.intent_id INTO recorded_intent;
  IF recorded_intent IS NULL THEN RETURN false; END IF;
  UPDATE public.message_intent m SET state='provider_accepted'
    WHERE m.tenant_id=source_tenant AND m.intent_id=recorded_intent AND m.state='pending';
  RETURN true;
END;
$record$;
ALTER FUNCTION public.seats_record_local_notice_provider_outcome(uuid,uuid,text) OWNER TO seats_publication_worker;
REVOKE ALL ON FUNCTION public.seats_record_local_notice_provider_outcome(uuid,uuid,text) FROM PUBLIC,seats_app;
GRANT EXECUTE ON FUNCTION public.seats_record_local_notice_provider_outcome(uuid,uuid,text) TO seats_worker;

-- 0072 accepted only the sink's fixed witness key label. A real provider labels its witness
-- key with a UUID, so accept that shape as well. Owner and grants are kept by OR REPLACE.
CREATE OR REPLACE FUNCTION public.seats_witness_local_event_reminder(id uuid, key_id text, mac text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF session_user <> 'seats_worker' OR NOT public.seats_local_mock_delivery_admitted() OR key_id IS NULL
      OR (key_id <> 'local-fixture-v1'
          AND key_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$')
      OR mac IS NULL OR mac !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'Invalid local reminder witness' USING ERRCODE='55000';
  END IF;
  UPDATE public.local_event_reminder_recipient SET witness_key_id=key_id,witness_mac=mac
    WHERE notice_id=id AND state='claimed' AND witness_mac IS NULL;
  RETURN FOUND;
END $$;
