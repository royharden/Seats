-- Source-only additive configuration. No acceptance, policy value, live numeric
-- default, backfill or contact grant is created. Roy's Oct9 working default of
-- three hours remains distinct from the build-contract provisional launch label.
-- A separately authorized owner inserts an immutable edition in the SAME Tx as
-- its new planning context/source epoch, under the canonical all-writer guards.
-- The policy acceptance referenced here is a separately accepted contact policy,
-- not the ride-together policy or ready-window/validity-grace configuration.
CREATE TABLE public.dispatch_publication_producer_configuration (
  tenant_id uuid NOT NULL,
  occurrence_id uuid NOT NULL,
  configuration_revision text NOT NULL CHECK (btrim(configuration_revision)<>''),
  config_revision text NOT NULL CHECK (btrim(config_revision)<>''),
  config_authority_ref text NOT NULL CHECK (btrim(config_authority_ref)<>''),
  source_input_version integer NOT NULL CHECK (source_input_version>=1),
  fixture_ref text NOT NULL CHECK (btrim(fixture_ref)<>''),
  source_authority_ref text NOT NULL CHECK (btrim(source_authority_ref)<>''),
  source_revision integer NOT NULL CHECK (source_revision>=1),
  qualification text NOT NULL CHECK (qualification IN ('synthetic-fixture','accepted-configuration')),
  matrix_revision text NOT NULL CHECK (btrim(matrix_revision)<>''),
  contact_policy_digest text NOT NULL CHECK (contact_policy_digest ~ '^[0-9a-f]{64}$'),
  contact_policy_id text NOT NULL CHECK (contact_policy_id='seats.assignment-contact'),
  contact_policy_version integer NOT NULL CHECK (contact_policy_version>=1),
  effective_from timestamptz NOT NULL,
  effective_to timestamptz NOT NULL,
  PRIMARY KEY (tenant_id,occurrence_id,configuration_revision),
  UNIQUE (tenant_id,occurrence_id,config_revision),
  FOREIGN KEY (tenant_id,occurrence_id) REFERENCES public.dispatch_planning_context(tenant_id,occurrence_id),
  FOREIGN KEY (tenant_id,matrix_revision) REFERENCES public.dispatch_recorded_matrix(tenant_id,matrix_revision),
  FOREIGN KEY (tenant_id,contact_policy_digest) REFERENCES public.dispatch_policy_acceptance(tenant_id,policy_digest),
  CHECK (isfinite(effective_from) AND isfinite(effective_to) AND effective_from<effective_to)
);
ALTER TABLE public.dispatch_publication_producer_configuration ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.dispatch_publication_producer_configuration FORCE ROW LEVEL SECURITY;
CREATE POLICY dispatch_publication_producer_configuration_isolation
 ON public.dispatch_publication_producer_configuration
 USING (tenant_id=NULLIF(current_setting('seats.tenant_id',true),'')::uuid);
REVOKE ALL ON public.dispatch_publication_producer_configuration FROM PUBLIC,seats_app,seats_worker,seats_publication_worker;
GRANT SELECT ON public.dispatch_publication_producer_configuration TO seats_app;
-- The actual accepted contact-policy JSON remains the ONE designation source.
-- Legacy exact3-field content has no designation data. The explicit accepted
-- minor-leader-designations-v1 content includes only subject/owner/contact IDs;
-- its whole digest/version/acceptance and this interval are checked by the
-- same-Tx data reader. No policy value or designation is seeded here.

-- Exact0019 historical DATA projection for the trusted application server.
-- IMPORTANT: GUC tenant/actor + membership are NOT authentication. seats_app is
-- the existing trusted server boundary, not an end-user SQL login. The producer
-- MUST verify its ORIGINAL authenticated request/current publish-plan grant and
-- exact original Tx before AND after this call. This SQL function cannot prove
-- that a caller passed through a JavaScript path; it grants no send permission.
DO $producer_owner$
DECLARE r record;
BEGIN
  IF NOT EXISTS(SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='seats_publication_producer') THEN
    CREATE ROLE seats_publication_producer NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION;
  END IF;
  SELECT * INTO STRICT r FROM pg_catalog.pg_roles WHERE rolname='seats_publication_producer';
  IF r.rolcanlogin OR r.rolsuper OR r.rolbypassrls OR r.rolcreatedb OR r.rolcreaterole OR r.rolinherit OR r.rolreplication
    OR EXISTS(SELECT 1 FROM pg_catalog.pg_auth_members WHERE roleid=r.oid OR member=r.oid)
    OR pg_catalog.has_schema_privilege(r.oid,'public','CREATE')
    OR EXISTS(SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','f')
      AND (pg_catalog.has_any_column_privilege(r.oid,c.oid,'SELECT')
        OR pg_catalog.has_table_privilege(r.oid,c.oid,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'))) THEN
    RAISE EXCEPTION 'unexpected publication producer owner state';
  END IF;
  IF pg_catalog.to_regclass('public.message_intent') IS NULL
    OR pg_catalog.to_regclass('public.delivery_attempt') IS NULL THEN
    RAISE EXCEPTION 'exact messaging storage19 prerequisite absent';
  END IF;
  IF EXISTS(SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relname IN ('membership','occurrence','dispatch_publication_notice','message_intent','delivery_attempt')
      AND (NOT c.relrowsecurity OR NOT c.relforcerowsecurity)) THEN
    RAISE EXCEPTION 'producer read requires forced tenant isolation';
  END IF;
END;
$producer_owner$;
-- A preexisting role must have been inert as well as trusted; do not silently
-- carry unknown old SELECT grants into this fixed narrow owner profile.
GRANT USAGE ON SCHEMA public TO seats_publication_producer;
GRANT SELECT(tenant_id,person_id,capabilities) ON public.membership TO seats_publication_producer;
GRANT SELECT(tenant_id,occurrence_id) ON public.occurrence TO seats_publication_producer;
GRANT SELECT(tenant_id,occurrence_id,outbox_id,plan_id,recipient_person_id,recipient_audience,params)
 ON public.dispatch_publication_notice TO seats_publication_producer;
GRANT SELECT(tenant_id,intent_id,state,source_outbox_id,plan_id,occurrence_id,recipient_person_id,logical_key,purpose,
 delivery_class,template_id,template_version,params,revision_pins,pinned_locale,subject_revision,assignment_id)
 ON public.message_intent TO seats_publication_producer;
GRANT SELECT(tenant_id,attempt_id,intent_id,client_ref,provider_sid,state)
 ON public.delivery_attempt TO seats_publication_producer;
-- Existing public tenant policies cover membership/occurrence/notice. Exact19
-- private tables need explicit SELECT-only owner policies under FORCE RLS.
CREATE POLICY message_intent_producer_read ON public.message_intent FOR SELECT TO seats_publication_producer
 USING (tenant_id=NULLIF(current_setting('seats.tenant_id',true),'')::uuid);
CREATE POLICY delivery_attempt_producer_read ON public.delivery_attempt FOR SELECT TO seats_publication_producer
 USING (tenant_id=NULLIF(current_setting('seats.tenant_id',true),'')::uuid);

CREATE FUNCTION public.seats_read_producer_prior_submission(
 p_tenant uuid,p_occurrence uuid,p_source uuid,p_plan uuid,p_recipient uuid,p_audience text)
RETURNS TABLE(intent_id text,intent_state text,intent_source text,intent_plan text,intent_occurrence text,
 intent_recipient text,intent_logical_key text,intent_purpose text,delivery_class text,template_id text,
 intent_template_version integer,intent_params_match boolean,revision_pins jsonb,pinned_locale text,
 intent_subject_revision integer,intent_assignment text,attempt_id text,attempt_intent text,client_ref text,
 provider_sid text,attempt_state text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $body$
BEGIN
  IF session_user<>'seats_app' OR current_user<>'seats_publication_producer'
    OR current_setting('transaction_isolation')<>'read committed'
    OR p_tenant IS NULL OR p_occurrence IS NULL OR p_source IS NULL OR p_plan IS NULL OR p_recipient IS NULL
    OR p_audience IS NULL OR p_audience NOT IN ('driver','requester')
    OR current_setting('seats.tenant_id',true) IS DISTINCT FROM p_tenant::text
    OR NULLIF(current_setting('seats.actor_id',true),'') IS NULL THEN
    RAISE EXCEPTION 'producer prior submission unavailable' USING ERRCODE='42501';
  END IF;
  -- Every legitimate authority/source/submission writer must take this same
  -- mutex BEFORE row locks. A source-only inventory is not concurrency proof.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('seats-current-authority-v1',0));
  IF NOT EXISTS(SELECT 1 FROM public.membership m WHERE m.tenant_id=p_tenant
      AND m.person_id::text=current_setting('seats.actor_id',true)
      AND m.capabilities @> ARRAY['member','super-leader']::text[])
    OR NOT EXISTS(SELECT 1 FROM public.occurrence o WHERE o.tenant_id=p_tenant AND o.occurrence_id=p_occurrence) THEN
    RAISE EXCEPTION 'producer prior submission unavailable' USING ERRCODE='42501';
  END IF;
  -- Do not filter intent/attempt states, pick one attempt, or coalesce nullable
  -- assignment_id. Actual many-assignment lineage is dispatch_notice_assignment
  -- plus subject rows, checked by the consumer against immutable source pins.
  -- Superseded intent + genuine accepted/delivered attempt may be historical DATA
  -- only after that complete lineage check; none of these rows authorizes a send.
  RETURN QUERY
  SELECT i.intent_id::text,i.state,i.source_outbox_id::text,i.plan_id::text,i.occurrence_id::text,
    i.recipient_person_id::text,i.logical_key,i.purpose,i.delivery_class,i.template_id,i.template_version,
    (i.params=n.params),i.revision_pins,i.pinned_locale,i.subject_revision,i.assignment_id::text,
    a.attempt_id::text,a.intent_id::text,a.client_ref::text,a.provider_sid,a.state
  FROM public.dispatch_publication_notice n
  JOIN public.message_intent i ON i.tenant_id=n.tenant_id AND i.source_outbox_id=n.outbox_id
  JOIN public.delivery_attempt a ON a.tenant_id=i.tenant_id AND a.intent_id=i.intent_id
  WHERE n.tenant_id=p_tenant AND n.occurrence_id=p_occurrence AND n.outbox_id=p_source
    AND n.plan_id=p_plan AND n.recipient_person_id=p_recipient AND n.recipient_audience=p_audience;
END;
$body$;
ALTER FUNCTION public.seats_read_producer_prior_submission(uuid,uuid,uuid,uuid,uuid,text) OWNER TO seats_publication_producer;
REVOKE ALL ON FUNCTION public.seats_read_producer_prior_submission(uuid,uuid,uuid,uuid,uuid,text)
 FROM PUBLIC,seats_worker,seats_publication_worker;
GRANT EXECUTE ON FUNCTION public.seats_read_producer_prior_submission(uuid,uuid,uuid,uuid,uuid,text) TO seats_app;
