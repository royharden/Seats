-- RD-4 (Pair 4 range 0060-0069). Requires 0014, 0015, 0019, 0060, 0061.
-- The worker login's withheld permissions for publication notices, and the guarded
-- dispatch step that follows a finalized enqueue. NOT RUN against PostgreSQL when written.
--
-- Everything the seats_worker login gains here is EXECUTE on fixed SECURITY DEFINER
-- functions owned by the NOLOGIN seats_publication_worker. The login still has no table
-- privilege on message_intent, delivery_attempt, contact_point or text_consent.
-- Every function below (and the 0061 finalizer) refuses with SQLSTATE 55000 unless the
-- database carries the local/test mock-delivery admission marker, so a production
-- database keeps refusing exactly as before these grants.

-- Storage for the single guarded attempt. The owner role gets row access; the login none.
ALTER TABLE public.delivery_attempt ADD COLUMN request_witness jsonb
  CHECK (request_witness IS NULL OR jsonb_typeof(request_witness)='object');
-- One attempt per intent: a replay or a restart can never create a second submission.
-- A later reviewed retry/reconcile design must replace this index deliberately.
CREATE UNIQUE INDEX delivery_attempt_one_per_intent ON public.delivery_attempt(tenant_id,intent_id);
CREATE UNIQUE INDEX delivery_attempt_client_ref ON public.delivery_attempt(tenant_id,client_ref);
CREATE POLICY local_attempt_worker_tenant ON public.delivery_attempt TO seats_publication_worker
  USING (tenant_id=nullif(current_setting('seats.tenant_id',true),'')::uuid)
  WITH CHECK (tenant_id=nullif(current_setting('seats.tenant_id',true),'')::uuid);
REVOKE ALL ON public.delivery_attempt FROM PUBLIC,seats_app,seats_worker;
GRANT SELECT,INSERT ON public.delivery_attempt TO seats_publication_worker;
GRANT UPDATE(state,provider_sid,request_witness) ON public.delivery_attempt TO seats_publication_worker;
CREATE POLICY finalized_intent_state ON public.message_intent FOR UPDATE TO seats_publication_worker
  USING (tenant_id=nullif(current_setting('seats.tenant_id',true),'')::uuid)
  WITH CHECK (tenant_id=nullif(current_setting('seats.tenant_id',true),'')::uuid);
GRANT SELECT ON public.message_intent TO seats_publication_worker;
GRANT UPDATE(state) ON public.message_intent TO seats_publication_worker;

-- Claim the one attempt for a finalized, still pending intent and return what the local
-- mock provider needs. Zero rows = nothing may be sent: unknown/expired source, membership
-- ended (0014 source is NULL), revision closed or held, no finalized pending intent, an
-- attempt already exists, no single current phone, or texts not currently consented.
-- The 0014 source call authenticates the actual login, fixes the tenant from the stored
-- outbox row and takes the authority/occurrence/input locks before any row lock here.
CREATE FUNCTION public.seats_claim_local_notice_dispatch(p_source uuid,p_attempt uuid)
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
  IF NOT FOUND OR i.state<>'pending' OR i.recipient_person_id IS DISTINCT FROM recipient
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
  IF NOT FOUND THEN RETURN; END IF;
  INSERT INTO public.delivery_attempt(tenant_id,attempt_id,intent_id,client_ref,state)
    VALUES(source_tenant,p_attempt,i.intent_id,p_attempt::text,'claimed');
  RETURN QUERY SELECT source_tenant,i.intent_id,recipient,scope->>'audience',c.value,
    i.template_id,i.template_version,i.pinned_locale,i.params;
END;
$claim$;
ALTER FUNCTION public.seats_claim_local_notice_dispatch(uuid,uuid) OWNER TO seats_publication_worker;
REVOKE ALL ON FUNCTION public.seats_claim_local_notice_dispatch(uuid,uuid) FROM PUBLIC,seats_app;
GRANT EXECUTE ON FUNCTION public.seats_claim_local_notice_dispatch(uuid,uuid) TO seats_worker;

-- Same transaction as the claim: store the provider's request witness with the attempt
-- before any submission. false = no claimed, unwitnessed attempt for this source.
CREATE FUNCTION public.seats_witness_local_notice_dispatch(p_source uuid,p_attempt uuid,p_key_id text,p_mac text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $witness$
DECLARE scope jsonb; source_tenant uuid;
BEGIN
  IF NOT public.seats_local_mock_delivery_admitted() THEN
    RAISE EXCEPTION 'Local mock notice dispatch is not admitted in this database' USING ERRCODE='55000';
  END IF;
  scope := public.seats_publication_worker_source(NULL,p_source);
  IF scope IS NULL OR p_attempt IS NULL OR p_key_id IS NULL OR p_key_id !~ '^[A-Za-z0-9-]{1,100}$'
     OR p_mac IS NULL OR p_mac !~ '^[0-9a-f]{64}$' THEN RETURN false; END IF;
  source_tenant := (scope->>'tenant')::uuid;
  UPDATE public.delivery_attempt a
    SET request_witness=jsonb_build_object('version','v1','keyId',p_key_id,'mac',p_mac)
    FROM public.message_intent m
    WHERE a.tenant_id=source_tenant AND a.attempt_id=p_attempt AND a.state='claimed' AND a.request_witness IS NULL
      AND m.tenant_id=a.tenant_id AND m.intent_id=a.intent_id AND m.source_outbox_id=p_source;
  RETURN FOUND;
END;
$witness$;
ALTER FUNCTION public.seats_witness_local_notice_dispatch(uuid,uuid,text,text) OWNER TO seats_publication_worker;
REVOKE ALL ON FUNCTION public.seats_witness_local_notice_dispatch(uuid,uuid,text,text) FROM PUBLIC,seats_app;
GRANT EXECUTE ON FUNCTION public.seats_witness_local_notice_dispatch(uuid,uuid,text,text) TO seats_worker;

-- After the bounded mock submission. p_sid NULL records an unknown outcome and leaves the
-- intent pending; with the one-attempt index that source is never submitted again.
-- The source may have expired meanwhile, so the tenant comes from the stored outbox row;
-- the 0014 source call is kept for its login/role check and locks only.
CREATE FUNCTION public.seats_record_local_notice_outcome(p_source uuid,p_attempt uuid,p_sid uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $record$
DECLARE source_tenant uuid; recorded_intent uuid;
BEGIN
  IF NOT public.seats_local_mock_delivery_admitted() THEN
    RAISE EXCEPTION 'Local mock notice dispatch is not admitted in this database' USING ERRCODE='55000';
  END IF;
  PERFORM public.seats_publication_worker_source(NULL,p_source);
  IF p_source IS NULL OR p_attempt IS NULL
     OR (SELECT count(*) FROM public.domain_outbox b WHERE b.outbox_id=p_source)<>1 THEN RETURN false; END IF;
  SELECT b.tenant_id INTO source_tenant FROM public.domain_outbox b WHERE b.outbox_id=p_source;
  PERFORM pg_catalog.set_config('seats.tenant_id',source_tenant::text,true);
  UPDATE public.delivery_attempt a
    SET state=CASE WHEN p_sid IS NULL THEN 'outcome_unknown' ELSE 'provider_accepted' END,
        provider_sid=p_sid::text
    FROM public.message_intent m
    WHERE a.tenant_id=source_tenant AND a.attempt_id=p_attempt AND a.state='claimed'
      AND a.request_witness IS NOT NULL
      AND m.tenant_id=a.tenant_id AND m.intent_id=a.intent_id AND m.source_outbox_id=p_source
    RETURNING a.intent_id INTO recorded_intent;
  IF recorded_intent IS NULL THEN RETURN false; END IF;
  IF p_sid IS NOT NULL THEN
    UPDATE public.message_intent m SET state='provider_accepted'
      WHERE m.tenant_id=source_tenant AND m.intent_id=recorded_intent AND m.state='pending';
  END IF;
  RETURN true;
END;
$record$;
ALTER FUNCTION public.seats_record_local_notice_outcome(uuid,uuid,uuid) OWNER TO seats_publication_worker;
REVOKE ALL ON FUNCTION public.seats_record_local_notice_outcome(uuid,uuid,uuid) FROM PUBLIC,seats_app;
GRANT EXECUTE ON FUNCTION public.seats_record_local_notice_outcome(uuid,uuid,uuid) TO seats_worker;

-- The withheld finalizer permission. Without the admission marker the function still
-- stops with SQLSTATE 55000 before writing, so this EXECUTE confers nothing in production.
GRANT EXECUTE ON FUNCTION public.seats_finalize_publication_enqueue(uuid,uuid,uuid,text,text,bigint,uuid,text,text,text,text,text,text,text)
  TO seats_worker;
