-- INT8/D62 first source/lease layer. No origin, recipient DATA, route evaluator,
-- queue mount, provider or send permission. Operational lease: INT-approved 120s.
-- Apply only through a separately authorized canonical per-file BEGIN/COMMIT migration operation. Existing
-- migrations/proposed domain SQL remain unchanged; unexpected objects fail CREATE.
DO $guard$
DECLARE r record;
BEGIN
  FOR r IN SELECT * FROM pg_catalog.pg_roles WHERE rolname IN ('seats_app','seats_worker') LOOP
    IF NOT r.rolcanlogin OR r.rolsuper OR r.rolbypassrls OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication
      OR EXISTS(SELECT 1 FROM pg_catalog.pg_auth_members WHERE member=r.oid) THEN
      RAISE EXCEPTION 'unexpected application/worker role state';
    END IF;
  END LOOP;
  IF (SELECT count(*) FROM pg_catalog.pg_roles WHERE rolname IN ('seats_app','seats_worker')) <> 2 THEN
    RAISE EXCEPTION 'required application/worker roles absent';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='seats_publication_worker') THEN
    CREATE ROLE seats_publication_worker NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;
  SELECT * INTO STRICT r FROM pg_catalog.pg_roles WHERE rolname='seats_publication_worker';
  IF r.rolcanlogin OR r.rolsuper OR r.rolbypassrls OR r.rolcreaterole OR r.rolcreatedb OR r.rolinherit
    OR r.rolreplication OR EXISTS(SELECT 1 FROM pg_catalog.pg_auth_members WHERE roleid=r.oid OR member=r.oid) THEN
    RAISE EXCEPTION 'unexpected publication function owner state';
  END IF;
END;
$guard$;

-- One canonical lease identity, based on proposed-readiness.sql. There is no
-- second publication lease table. Additional fields are source-bound snapshots,
-- revalidated against actual relations at every use, never alternate source truth.
CREATE SEQUENCE public.messaging_lease_revision_seq AS bigint;
CREATE TABLE public.messaging_worker_lease (
  tenant_id uuid NOT NULL REFERENCES public.tenant(tenant_id),
  lease_id uuid NOT NULL,
  job_id uuid NOT NULL,
  occurrence_id uuid,
  purpose text NOT NULL CHECK(purpose IN ('messaging.dispatch','messaging.ingress','messaging.callback','messaging.reconcile','messaging.schedule')),
  holder_id text NOT NULL CHECK(btrim(holder_id)<>'' AND length(holder_id)<=200),
  lease_token_hash text NOT NULL CHECK(lease_token_hash ~ '^[0-9a-f]{64}$'),
  permitted_person_ids uuid[] NOT NULL,
  lease_until timestamptz NOT NULL,
  revoked_at timestamptz,
  revision bigint NOT NULL DEFAULT nextval('public.messaging_lease_revision_seq'),
  recipient_person_id uuid,
  recipient_audience text CHECK(recipient_audience IN ('driver','requester')),
  about_person_ids uuid[],
  change_class text CHECK(change_class IN ('changed_pickup','other_plan_change')),
  source_fingerprint text CHECK(source_fingerprint ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY(tenant_id,lease_id),
  UNIQUE(tenant_id,job_id,purpose),
  FOREIGN KEY(tenant_id,job_id) REFERENCES public.domain_outbox(tenant_id,outbox_id),
  FOREIGN KEY(tenant_id,occurrence_id) REFERENCES public.occurrence(tenant_id,occurrence_id)
);
CREATE FUNCTION public.messaging_lease_next_revision() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $body$
BEGIN NEW.revision:=nextval('public.messaging_lease_revision_seq'); RETURN NEW; END;
$body$;
REVOKE ALL ON FUNCTION public.messaging_lease_next_revision() FROM PUBLIC;
CREATE TRIGGER messaging_lease_revision BEFORE UPDATE ON public.messaging_worker_lease
FOR EACH ROW EXECUTE FUNCTION public.messaging_lease_next_revision();
ALTER TABLE public.messaging_worker_lease ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.messaging_worker_lease FORCE ROW LEVEL SECURITY;
CREATE POLICY messaging_lease_private_scope ON public.messaging_worker_lease TO seats_publication_worker
  USING(tenant_id=nullif(current_setting('seats.tenant_id',true),'')::uuid)
  WITH CHECK(tenant_id=nullif(current_setting('seats.tenant_id',true),'')::uuid);
REVOKE ALL ON public.messaging_worker_lease FROM PUBLIC,seats_app,seats_worker;
GRANT SELECT,INSERT,UPDATE ON public.messaging_worker_lease TO seats_publication_worker;
GRANT USAGE ON SEQUENCE public.messaging_lease_revision_seq TO seats_publication_worker;
GRANT USAGE ON SCHEMA public TO seats_publication_worker;

-- Existing forced tenant policies continue to apply. This NOLOGIN role is only
-- reachable through fixed functions below; no worker canonical-table SELECT.
GRANT SELECT ON public.domain_outbox,public.dispatch_publication_notice,
  public.dispatch_notice_subject,public.dispatch_notice_assignment,public.dispatch_plan,
  public.dispatch_route,public.dispatch_assignment_leg,public.dispatch_assignment_person,
  public.occurrence,public.membership TO seats_publication_worker;
-- PostgreSQL requires an UPDATE privilege for SELECT ... FOR SHARE. Grant one
-- column only to the unreachable NOLOGIN function owner, never app/worker. None
-- of the fixed functions updates these canonical relations.
GRANT UPDATE(tenant_id) ON public.domain_outbox,public.dispatch_publication_notice,
  public.dispatch_notice_subject,public.dispatch_notice_assignment,public.dispatch_plan,
  public.dispatch_route,public.dispatch_assignment_leg,public.dispatch_assignment_person,
  public.occurrence,public.membership TO seats_publication_worker;
-- Outbox is already globally relay-readable by seats_worker. Only this relation
-- needs pre-context discovery; the private function refuses ambiguous source IDs.
CREATE POLICY domain_outbox_publication_lookup ON public.domain_outbox FOR SELECT TO seats_publication_worker USING(true);

-- Private canonical source reconstruction. Null means missing/unsupported source;
-- permission/SQL failures escape and force rollback. No raw contact or payload is
-- returned publicly. Actual source/recipient/display evaluators remain necessary.
CREATE FUNCTION public.seats_publication_worker_source(p_tenant uuid,p_source uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $body$
DECLARE
  tenant_key uuid; occurrence_key uuid; b public.domain_outbox%ROWTYPE;
  n public.dispatch_publication_notice%ROWTYPE; o public.occurrence%ROWTYPE;
  p public.dispatch_plan%ROWTYPE; subjects uuid[]; assignment_ids uuid[];
  payload_assignments uuid[]; payload_subjects uuid[]; payload_displayed uuid[];
  all_people uuid[]; resource_key text; linked jsonb; scope jsonb; member_revision bigint;
BEGIN
  -- In a definer, current_user is the NOLOGIN function owner. session_user is
  -- the actual login; current_setting(role) detects a SET ROLE impersonation.
  IF session_user<>'seats_worker' OR current_user<>'seats_publication_worker'
    OR coalesce(current_setting('role',true),'none') NOT IN ('none','seats_worker')
    OR NOT EXISTS(SELECT 1 FROM pg_catalog.pg_roles r WHERE rolname=session_user AND rolcanlogin
      AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreaterole AND NOT rolcreatedb AND NOT rolreplication
      AND NOT EXISTS(SELECT 1 FROM pg_catalog.pg_auth_members WHERE member=r.oid))
    OR NOT EXISTS(SELECT 1 FROM pg_catalog.pg_roles r WHERE rolname=current_user
      AND NOT rolcanlogin AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreaterole AND NOT rolcreatedb
      AND NOT rolreplication AND NOT rolinherit
      AND NOT EXISTS(SELECT 1 FROM pg_catalog.pg_auth_members WHERE roleid=r.oid OR member=r.oid))
    OR current_setting('transaction_isolation')<>'read committed' THEN
    RAISE EXCEPTION 'publication worker source unavailable' USING ERRCODE='42501';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('seats-current-authority-v1',0));
  IF p_source IS NULL THEN RETURN NULL; END IF;
  IF (SELECT count(*) FROM public.domain_outbox WHERE outbox_id=p_source)<>1 THEN RETURN NULL; END IF;
  SELECT tenant_id INTO tenant_key FROM public.domain_outbox WHERE outbox_id=p_source;
  IF p_tenant IS NOT NULL AND p_tenant<>tenant_key THEN RETURN NULL; END IF;
  -- Context is derived from the unique stored outbox, never a queued tenant DTO.
  PERFORM pg_catalog.set_config('seats.tenant_id',tenant_key::text,true);
  SELECT occurrence_id INTO occurrence_key FROM public.dispatch_publication_notice
    WHERE tenant_id=tenant_key AND outbox_id=p_source;
  IF occurrence_key IS NULL THEN RETURN NULL; END IF;
  SELECT * INTO o FROM public.occurrence WHERE tenant_id=tenant_key AND occurrence_id=occurrence_key FOR SHARE;
  IF NOT FOUND OR o.status NOT IN ('scheduled','cancelled') THEN RETURN NULL; END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('seats:occ-input:'||tenant_key::text||':'||occurrence_key::text,0));
  -- Same sorted global resource keys as publication writers. All actual authority
  -- writers must honor the canonical pre-row-lock mutex; its presence alone is
  -- not a proof that all deployed writers do so.
  FOR resource_key IN SELECT DISTINCT k FROM (
    SELECT 'seats:resource:driver:'||r.driver_person_id::text AS k
      FROM public.dispatch_notice_assignment l JOIN public.dispatch_route r
      ON r.tenant_id=l.tenant_id AND r.route_id=l.route_id
      WHERE l.tenant_id=tenant_key AND l.source_outbox_id=p_source
    UNION ALL SELECT 'seats:resource:vehicle:'||r.vehicle_id::text
      FROM public.dispatch_notice_assignment l JOIN public.dispatch_route r
      ON r.tenant_id=l.tenant_id AND r.route_id=l.route_id
      WHERE l.tenant_id=tenant_key AND l.source_outbox_id=p_source
  ) resources ORDER BY k LOOP
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(resource_key,0));
  END LOOP;
  SELECT * INTO b FROM public.domain_outbox WHERE tenant_id=tenant_key AND outbox_id=p_source FOR SHARE;
  SELECT * INTO n FROM public.dispatch_publication_notice WHERE tenant_id=tenant_key AND outbox_id=p_source FOR SHARE;
  IF n.outbox_id IS NULL OR b.intent<>'messaging.dispatch' OR n.recipient_audience NOT IN ('driver','requester') THEN RETURN NULL; END IF;
  SELECT * INTO p FROM public.dispatch_plan WHERE tenant_id=tenant_key AND plan_id=n.plan_id AND occurrence_id=occurrence_key FOR SHARE;
  IF NOT FOUND OR p.plan_revision>o.publication_revision
    OR (n.purpose='assignment' AND (o.status<>'scheduled' OR p.plan_revision<>o.publication_revision)) THEN RETURN NULL; END IF;
  PERFORM 1 FROM public.dispatch_notice_subject WHERE tenant_id=tenant_key AND source_outbox_id=p_source ORDER BY person_id FOR SHARE;
  PERFORM 1 FROM public.dispatch_notice_assignment WHERE tenant_id=tenant_key AND source_outbox_id=p_source ORDER BY assignment_id FOR SHARE;
  PERFORM 1 FROM public.dispatch_assignment_leg a JOIN public.dispatch_notice_assignment l
    ON l.tenant_id=a.tenant_id AND l.assignment_id=a.assignment_id
    WHERE l.tenant_id=tenant_key AND l.source_outbox_id=p_source ORDER BY a.assignment_id FOR SHARE OF a;
  PERFORM 1 FROM public.dispatch_route r JOIN public.dispatch_notice_assignment l
    ON l.tenant_id=r.tenant_id AND l.route_id=r.route_id
    WHERE l.tenant_id=tenant_key AND l.source_outbox_id=p_source ORDER BY r.route_id FOR SHARE OF r;
  PERFORM 1 FROM public.dispatch_assignment_person a JOIN public.dispatch_notice_assignment l
    ON l.tenant_id=a.tenant_id AND l.assignment_id=a.assignment_id
    WHERE l.tenant_id=tenant_key AND l.source_outbox_id=p_source ORDER BY a.assignment_id,a.person_id FOR SHARE OF a;
  SELECT array_agg(person_id ORDER BY person_id) INTO subjects FROM public.dispatch_notice_subject
    WHERE tenant_id=tenant_key AND source_outbox_id=p_source;
  SELECT array_agg(assignment_id ORDER BY assignment_id) INTO assignment_ids FROM public.dispatch_notice_assignment
    WHERE tenant_id=tenant_key AND source_outbox_id=p_source;
  IF coalesce(cardinality(subjects),0)=0 OR coalesce(cardinality(assignment_ids),0)=0 THEN RETURN NULL; END IF;
  SELECT revision INTO member_revision FROM public.membership WHERE tenant_id=tenant_key
    AND person_id=n.recipient_person_id AND 'member'=ANY(capabilities) FOR SHARE;
  IF member_revision IS NULL THEN RETURN NULL; END IF;
  -- Reconstruct all linked lineage from actual tables, not payload ID claims.
  SELECT jsonb_agg(jsonb_build_object('assignment',a.assignment_id,'route',a.route_id,
    'request',a.request_id,'direction',a.direction,'active',a.active,'plan',r.plan_id,
    'linkedPlan',l.plan_id,'linkedRevision',l.plan_revision,'driver',r.driver_person_id,
    'vehicle',r.vehicle_id,'people',(SELECT jsonb_agg(jsonb_build_object('id',ap.person_id,'active',ap.active) ORDER BY ap.person_id)
      FROM public.dispatch_assignment_person ap WHERE ap.tenant_id=a.tenant_id AND ap.assignment_id=a.assignment_id)) ORDER BY a.assignment_id)
    INTO linked FROM public.dispatch_notice_assignment l
    JOIN public.dispatch_assignment_leg a ON a.tenant_id=l.tenant_id AND a.assignment_id=l.assignment_id AND a.route_id=l.route_id AND a.occurrence_id=occurrence_key
    JOIN public.dispatch_route r ON r.tenant_id=a.tenant_id AND r.route_id=a.route_id AND r.plan_id=l.plan_id AND r.occurrence_id=occurrence_key
    JOIN public.dispatch_plan lp ON lp.tenant_id=r.tenant_id AND lp.plan_id=r.plan_id AND lp.plan_revision=l.plan_revision
    WHERE l.tenant_id=tenant_key AND l.source_outbox_id=p_source
      AND l.plan_revision<=p.plan_revision
      AND (l.plan_revision<>p.plan_revision OR l.plan_id=p.plan_id);
  IF jsonb_array_length(linked) IS DISTINCT FROM cardinality(assignment_ids) THEN RETURN NULL; END IF;
  IF n.purpose='assignment' AND EXISTS(SELECT 1 FROM public.dispatch_notice_assignment l
    JOIN public.dispatch_assignment_leg a ON a.tenant_id=l.tenant_id AND a.assignment_id=l.assignment_id
    JOIN public.dispatch_route r ON r.tenant_id=a.tenant_id AND r.route_id=a.route_id
    WHERE l.tenant_id=tenant_key AND l.source_outbox_id=p_source
      AND (NOT a.active OR r.plan_id<>n.plan_id OR EXISTS(SELECT 1 FROM public.dispatch_assignment_person ap
        WHERE ap.tenant_id=a.tenant_id AND ap.assignment_id=a.assignment_id AND NOT ap.active))) THEN RETURN NULL; END IF;
  SELECT array_agg(DISTINCT ap.person_id ORDER BY ap.person_id) INTO all_people
    FROM public.dispatch_assignment_person ap JOIN public.dispatch_notice_assignment l
    ON l.tenant_id=ap.tenant_id AND l.assignment_id=ap.assignment_id
    WHERE l.tenant_id=tenant_key AND l.source_outbox_id=p_source;
  IF NOT(subjects<@coalesce(all_people,ARRAY[]::uuid[]))
    OR (n.recipient_audience='driver' AND subjects IS DISTINCT FROM all_people)
    OR (n.recipient_audience='driver' AND EXISTS(SELECT 1 FROM public.dispatch_notice_assignment l
      JOIN public.dispatch_route r ON r.tenant_id=l.tenant_id AND r.route_id=l.route_id
      WHERE l.tenant_id=tenant_key AND l.source_outbox_id=p_source AND r.driver_person_id<>n.recipient_person_id)) THEN RETURN NULL; END IF;
  IF jsonb_typeof(b.payload)<>'object' OR jsonb_typeof(b.payload->'assignmentIds')<>'array'
    OR jsonb_typeof(b.payload->'aboutPersonIds')<>'array' OR jsonb_typeof(b.payload->'displayedSubjectIds')<>'array' THEN RETURN NULL; END IF;
  SELECT array_agg(v::uuid ORDER BY v::uuid) INTO payload_assignments FROM jsonb_array_elements_text(b.payload->'assignmentIds') v;
  SELECT array_agg(v::uuid ORDER BY v::uuid) INTO payload_subjects FROM jsonb_array_elements_text(b.payload->'aboutPersonIds') v;
  SELECT array_agg(v::uuid ORDER BY v::uuid) INTO payload_displayed FROM jsonb_array_elements_text(b.payload->'displayedSubjectIds') v;
  IF payload_assignments IS DISTINCT FROM assignment_ids OR payload_subjects IS DISTINCT FROM subjects OR payload_displayed IS DISTINCT FROM subjects
    OR b.payload->>'eventType' IS DISTINCT FROM 'dispatch.publication_notice'
    OR b.payload->>'messagingPurpose' IS DISTINCT FROM 'messaging.dispatch'
    OR b.payload->>'recipientKind' IS DISTINCT FROM 'member'
    OR b.payload->'permittedPersonIds' IS DISTINCT FROM jsonb_build_array(n.recipient_person_id::text)
    OR b.payload->>'tenantId' IS DISTINCT FROM tenant_key::text OR b.payload->>'outboxId' IS DISTINCT FROM p_source::text
    OR b.payload->>'occurrenceId' IS DISTINCT FROM occurrence_key::text OR b.payload->>'planId' IS DISTINCT FROM n.plan_id::text
    OR b.payload->>'recipientPersonId' IS DISTINCT FROM n.recipient_person_id::text
    OR b.payload->>'recipientAudience' IS DISTINCT FROM n.recipient_audience
    OR b.payload->>'contactRevision' IS DISTINCT FROM n.contact_revision
    OR b.payload->>'consentRevision' IS DISTINCT FROM n.consent_revision
    OR b.payload->>'recipientAuthorityRevision' IS DISTINCT FROM n.recipient_authority_revision
    OR b.payload->>'template' IS DISTINCT FROM n.template OR b.payload->>'templateVersion' IS DISTINCT FROM n.template_version
    OR b.payload->>'locale' IS DISTINCT FROM n.locale OR b.payload->>'purpose' IS DISTINCT FROM n.purpose
    OR b.payload->>'logicalKey' IS DISTINCT FROM n.logical_key OR b.payload->'params' IS DISTINCT FROM n.params
    OR (b.payload->>'planRevision') IS DISTINCT FROM p.plan_revision::text
    OR coalesce(b.payload->>'occurrenceRevision','') !~ '^[1-9][0-9]*$'
    OR (b.payload->>'occurrenceRevision')::numeric>o.revision THEN RETURN NULL; END IF;
  IF (b.payload->>'expiresAt')::timestamptz IS DISTINCT FROM n.expires_at
    OR (n.expires_at IS NOT NULL AND n.expires_at<=clock_timestamp())
    OR (n.purpose='changed_assignment' AND coalesce(b.payload->>'changeClass','') NOT IN ('changed_pickup','other_plan_change'))
    OR (n.purpose<>'changed_assignment' AND b.payload->>'changeClass' IS NOT NULL) THEN RETURN NULL; END IF;
  scope:=jsonb_build_object('tenant',tenant_key,'source',p_source,'occurrence',occurrence_key,
    'recipient',n.recipient_person_id,'audience',n.recipient_audience,'about',subjects,
    'changeClass',b.payload->>'changeClass','outboxCommand',b.command_id,'payload',b.payload,'notice',to_jsonb(n),'plan',to_jsonb(p),
    'occurrenceRevision',o.revision,'inputVersion',o.input_version,'progressVersion',o.progress_version,
    'publicationRevision',o.publication_revision,'occurrenceStatus',o.status,
    'memberRevision',member_revision,'linked',linked);
  RETURN jsonb_build_object('tenant',tenant_key,'source',p_source,'occurrence',occurrence_key,
    'recipient',n.recipient_person_id,'audience',n.recipient_audience,'about',subjects,
    'changeClass',b.payload->>'changeClass','noticeExpiresAt',n.expires_at,
    'fingerprint',encode(public.digest(scope::text,'sha256'),'hex'));
END;
$body$;
ALTER FUNCTION public.seats_publication_worker_source(uuid,uuid) OWNER TO seats_publication_worker;
REVOKE ALL ON FUNCTION public.seats_publication_worker_source(uuid,uuid) FROM PUBLIC,seats_app,seats_worker;

CREATE FUNCTION public.seats_resolve_publication_worker_source(p_source uuid)
RETURNS TABLE(tenant_id uuid,source_outbox_id uuid,recipient_person_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $body$
DECLARE s jsonb;
BEGIN
  s:=public.seats_publication_worker_source(NULL,p_source);
  IF s IS NULL THEN RETURN; END IF;
  RETURN QUERY SELECT (s->>'tenant')::uuid,p_source,(s->>'recipient')::uuid;
END;
$body$;
ALTER FUNCTION public.seats_resolve_publication_worker_source(uuid) OWNER TO seats_publication_worker;
REVOKE ALL ON FUNCTION public.seats_resolve_publication_worker_source(uuid) FROM PUBLIC,seats_app;
GRANT EXECUTE ON FUNCTION public.seats_resolve_publication_worker_source(uuid) TO seats_worker;

-- Internal final check. Source reconstruction/locks precede lease row lock; the
-- fresh DB clock is sampled AFTER all waits. Never return stored token hashes.
CREATE FUNCTION public.seats_checked_publication_worker_lease(p_tenant uuid,p_source uuid,p_lease uuid,p_holder text,p_hash text,p_revision bigint)
RETURNS public.messaging_worker_lease LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $body$
DECLARE s jsonb; l public.messaging_worker_lease%ROWTYPE; now_at timestamptz; source_expires_at timestamptz;
BEGIN
  s:=public.seats_publication_worker_source(p_tenant,p_source);
  IF s IS NULL OR p_lease IS NULL OR p_holder IS NULL OR p_hash IS NULL OR p_hash !~ '^[0-9a-f]{64}$' THEN RETURN NULL; END IF;
  source_expires_at:=(s->>'noticeExpiresAt')::timestamptz;
  SELECT * INTO l FROM public.messaging_worker_lease WHERE tenant_id=p_tenant AND job_id=p_source
    AND purpose='messaging.dispatch' AND lease_id=p_lease FOR UPDATE;
  now_at:=clock_timestamp();
  IF l.lease_id IS NULL OR l.holder_id IS DISTINCT FROM p_holder OR l.lease_token_hash IS DISTINCT FROM p_hash
    OR (p_revision IS NOT NULL AND l.revision IS DISTINCT FROM p_revision) OR l.revoked_at IS NOT NULL OR l.lease_until<=now_at
    OR (source_expires_at IS NOT NULL AND now_at>=source_expires_at)
    OR l.occurrence_id IS DISTINCT FROM (s->>'occurrence')::uuid OR l.recipient_person_id IS DISTINCT FROM (s->>'recipient')::uuid
    OR l.recipient_audience IS DISTINCT FROM s->>'audience' OR l.change_class IS DISTINCT FROM s->>'changeClass'
    OR l.permitted_person_ids IS DISTINCT FROM ARRAY[(s->>'recipient')::uuid]
    OR to_jsonb(l.about_person_ids) IS DISTINCT FROM s->'about' OR l.source_fingerprint IS DISTINCT FROM s->>'fingerprint'
    THEN RETURN NULL; END IF;
  RETURN l;
END;
$body$;
ALTER FUNCTION public.seats_checked_publication_worker_lease(uuid,uuid,uuid,text,text,bigint) OWNER TO seats_publication_worker;
REVOKE ALL ON FUNCTION public.seats_checked_publication_worker_lease(uuid,uuid,uuid,text,text,bigint) FROM PUBLIC,seats_app,seats_worker;

CREATE FUNCTION public.seats_claim_publication_worker_lease(p_tenant uuid,p_source uuid,p_holder text,p_lease uuid,p_token_hash text)
RETURNS TABLE(tenant_id uuid,job_id uuid,lease_id uuid,occurrence_id uuid,purpose text,holder_id text,revision bigint,
  permitted_person_ids uuid[],recipient_person_id uuid,recipient_audience text,about_person_ids uuid[],valid_until timestamptz,database_now timestamptz,change_class text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $body$
DECLARE s jsonb; claimed uuid; l public.messaging_worker_lease%ROWTYPE; now_at timestamptz;
BEGIN
  s:=public.seats_publication_worker_source(p_tenant,p_source);
  IF s IS NULL OR p_tenant IS NULL OR p_lease IS NULL OR p_holder IS NULL OR btrim(p_holder)='' OR length(p_holder)>200
    OR p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN RETURN; END IF;
  INSERT INTO public.messaging_worker_lease AS target(tenant_id,lease_id,job_id,occurrence_id,purpose,holder_id,lease_token_hash,
    permitted_person_ids,lease_until,recipient_person_id,recipient_audience,about_person_ids,change_class,source_fingerprint)
    VALUES(p_tenant,p_lease,p_source,(s->>'occurrence')::uuid,'messaging.dispatch',p_holder,p_token_hash,
      ARRAY[(s->>'recipient')::uuid],clock_timestamp()+interval '120 seconds',(s->>'recipient')::uuid,s->>'audience',
      ARRAY(SELECT v::uuid FROM jsonb_array_elements_text(s->'about') v),s->>'changeClass',s->>'fingerprint')
    ON CONFLICT ON CONSTRAINT messaging_worker_lease_tenant_id_job_id_purpose_key DO UPDATE SET
      lease_id=excluded.lease_id,holder_id=excluded.holder_id,lease_token_hash=excluded.lease_token_hash,lease_until=excluded.lease_until
    WHERE target.revoked_at IS NULL AND target.lease_until<=clock_timestamp() AND target.source_fingerprint=excluded.source_fingerprint
      AND target.occurrence_id=excluded.occurrence_id AND target.permitted_person_ids=excluded.permitted_person_ids
      AND target.recipient_person_id=excluded.recipient_person_id AND target.recipient_audience=excluded.recipient_audience
      AND target.about_person_ids=excluded.about_person_ids AND target.change_class IS NOT DISTINCT FROM excluded.change_class
    RETURNING target.lease_id INTO claimed;
  IF claimed IS NULL THEN RETURN; END IF;
  l:=public.seats_checked_publication_worker_lease(p_tenant,p_source,claimed,p_holder,p_token_hash,NULL);
  now_at:=clock_timestamp();
  IF l.lease_id IS NULL OR l.lease_until<=now_at
    OR (s->>'noticeExpiresAt' IS NOT NULL AND now_at>=(s->>'noticeExpiresAt')::timestamptz) THEN RETURN; END IF;
  RETURN QUERY SELECT l.tenant_id,l.job_id,l.lease_id,l.occurrence_id,l.purpose,l.holder_id,l.revision,l.permitted_person_ids,
    l.recipient_person_id,l.recipient_audience,l.about_person_ids,l.lease_until,now_at,l.change_class;
END;
$body$;
ALTER FUNCTION public.seats_claim_publication_worker_lease(uuid,uuid,text,uuid,text) OWNER TO seats_publication_worker;
REVOKE ALL ON FUNCTION public.seats_claim_publication_worker_lease(uuid,uuid,text,uuid,text) FROM PUBLIC,seats_app;
GRANT EXECUTE ON FUNCTION public.seats_claim_publication_worker_lease(uuid,uuid,text,uuid,text) TO seats_worker;

CREATE FUNCTION public.seats_require_publication_worker_lease(p_tenant uuid,p_source uuid,p_lease uuid,p_token text,p_holder text,p_revision bigint)
RETURNS TABLE(tenant_id uuid,job_id uuid,lease_id uuid,occurrence_id uuid,purpose text,holder_id text,revision bigint,
  permitted_person_ids uuid[],recipient_person_id uuid,recipient_audience text,about_person_ids uuid[],valid_until timestamptz,database_now timestamptz,change_class text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $body$
DECLARE l public.messaging_worker_lease%ROWTYPE; now_at timestamptz; source_expires_at timestamptz;
BEGIN
  IF p_token IS NULL OR p_token !~ '^[0-9a-f]{64}$' OR p_revision IS NULL OR p_revision<1 THEN RETURN; END IF;
  l:=public.seats_checked_publication_worker_lease(p_tenant,p_source,p_lease,p_holder,encode(public.digest(p_token,'sha256'),'hex'),p_revision);
  IF l.lease_id IS NULL THEN RETURN; END IF;
  SELECT n.expires_at INTO source_expires_at FROM public.dispatch_publication_notice n
    WHERE n.tenant_id=l.tenant_id AND n.outbox_id=l.job_id FOR SHARE;
  IF NOT FOUND THEN RETURN; END IF;
  now_at:=clock_timestamp();
  IF l.lease_until<=now_at OR (source_expires_at IS NOT NULL AND now_at>=source_expires_at) THEN RETURN; END IF;
  RETURN QUERY SELECT l.tenant_id,l.job_id,l.lease_id,l.occurrence_id,l.purpose,l.holder_id,l.revision,l.permitted_person_ids,
    l.recipient_person_id,l.recipient_audience,l.about_person_ids,l.lease_until,now_at,l.change_class;
END;
$body$;
ALTER FUNCTION public.seats_require_publication_worker_lease(uuid,uuid,uuid,text,text,bigint) OWNER TO seats_publication_worker;
REVOKE ALL ON FUNCTION public.seats_require_publication_worker_lease(uuid,uuid,uuid,text,text,bigint) FROM PUBLIC,seats_app;
GRANT EXECUTE ON FUNCTION public.seats_require_publication_worker_lease(uuid,uuid,uuid,text,text,bigint) TO seats_worker;
