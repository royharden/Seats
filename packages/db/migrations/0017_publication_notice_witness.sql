-- Independent publication notice witnesses. Apply with canonical migration Tx.
-- Requires 0013 storage, 0014 lease/source and 0015 DATA. No 0016 dependency.
-- This is a source candidate; SQL/role/RLS/lock/rollback validation is separate.
DO $guard$
BEGIN
  IF to_regprocedure('public.seats_read_publication_origin(uuid,uuid,uuid,text,text,bigint)') IS NULL
    OR to_regprocedure('public.seats_checked_publication_worker_lease(uuid,uuid,uuid,text,text,bigint)') IS NULL THEN
    RAISE EXCEPTION 'publication origin/lease prerequisite absent';
  END IF;
END;
$guard$;

-- No defaults or UPDATE/backfill: historical rows retain unknown witnesses.
-- In particular an outbox changeClass is not an independent notice witness.
ALTER TABLE public.dispatch_publication_notice
  ADD COLUMN occurrence_revision integer CHECK (occurrence_revision >= 1),
  ADD COLUMN change_class text,
  ADD CONSTRAINT dispatch_notice_independent_witness CHECK (
    (occurrence_revision IS NULL AND change_class IS NULL)
    OR (occurrence_revision IS NOT NULL AND (
      (purpose='changed_assignment' AND change_class IS NOT NULL
        AND change_class IN ('changed_pickup','other_plan_change'))
      OR (purpose IN ('assignment','cancellation') AND change_class IS NULL)
    ))
  );

-- Replace only origin DATA; recipient facts and canonical lease/source stay.
CREATE OR REPLACE FUNCTION public.seats_read_publication_origin(p_tenant uuid,p_source uuid,p_lease uuid,p_token text,p_holder text,p_revision bigint)
RETURNS TABLE(origin jsonb) LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $body$
DECLARE
  l public.messaging_worker_lease%ROWTYPE; current_l public.messaging_worker_lease%ROWTYPE;
  n public.dispatch_publication_notice%ROWTYPE; b public.domain_outbox%ROWTYPE;
  p public.dispatch_plan%ROWTYPE; q public.dispatch_proposal%ROWTYPE; o public.occurrence%ROWTYPE;
  notice jsonb; outbox_notice jsonb; assignments jsonb; profiles jsonb;
  assignment_ids uuid[]; drivers uuid[]; profile_ids uuid[]; param_keys text[]; now_at timestamptz;
BEGIN
  IF p_token IS NULL OR p_token !~ '^[0-9a-f]{64}$' OR p_revision IS NULL OR p_revision<1 THEN RETURN; END IF;
  l:=public.seats_checked_publication_worker_lease(p_tenant,p_source,p_lease,p_holder,encode(public.digest(p_token,'sha256'),'hex'),p_revision);
  IF l.lease_id IS NULL THEN RETURN; END IF;
  -- The private checker already holds authority/occurrence/input/resources/source
  -- locks. Every additional row is selected only through this actual lease.
  SELECT stored_notice.* INTO n FROM public.dispatch_publication_notice stored_notice
    WHERE stored_notice.tenant_id=l.tenant_id AND stored_notice.outbox_id=l.job_id FOR SHARE;
  SELECT * INTO b FROM public.domain_outbox WHERE tenant_id=l.tenant_id AND outbox_id=l.job_id FOR SHARE;
  SELECT * INTO p FROM public.dispatch_plan WHERE tenant_id=l.tenant_id AND plan_id=n.plan_id FOR SHARE;
  SELECT * INTO q FROM public.dispatch_proposal WHERE tenant_id=l.tenant_id AND occurrence_id=l.occurrence_id AND proposal_id=p.proposal_id FOR SHARE;
  SELECT * INTO o FROM public.occurrence WHERE tenant_id=l.tenant_id AND occurrence_id=l.occurrence_id FOR SHARE;
  IF n.outbox_id IS NULL OR b.outbox_id IS NULL OR p.plan_id IS NULL OR q.proposal_id IS NULL OR o.occurrence_id IS NULL THEN RETURN; END IF;
  -- Independent relational witnesses, written by the causing publication.
  -- Legacy rows remain unknown: never reconstruct a class/revision from outbox.
  -- The original lease checker still locks/fingerprints the notice+outbox and
  -- source lineage; this DATA entry adds the missing independent comparison.
  IF n.occurrence_revision IS NULL
    OR n.occurrence_revision IS DISTINCT FROM q.occurrence_revision
    OR n.change_class IS DISTINCT FROM l.change_class THEN RETURN; END IF;
  IF n.contact_revision !~ '^[1-9][0-9]*$' OR n.consent_revision !~ '^[1-9][0-9]*$'
    OR n.recipient_authority_revision !~ '^[1-9][0-9]*$' OR n.template_version !~ '^[1-9][0-9]*$' THEN RETURN; END IF;
  -- Preserve the exact stored params only when their closed projection contains
  -- the declared display fields. No whole payload/profile/config/address return.
  IF jsonb_typeof(n.params)<>'object' THEN RETURN; END IF;
  SELECT array_agg(key ORDER BY key) INTO param_keys FROM jsonb_object_keys(n.params) key;
  IF n.purpose='cancellation' THEN
    -- The canonical cancellation catalogue has no display/leg params. Direction
    -- and historical subjects remain bound by actual stored assignment links.
    IF n.template<>'cancellation' OR n.params<>'{}'::jsonb THEN RETURN; END IF;
  ELSE
    IF (n.recipient_audience='driver' AND param_keys IS DISTINCT FROM ARRAY['firstNames','leg','signInUrl','stops'])
      OR (n.recipient_audience='requester' AND param_keys IS DISTINCT FROM ARRAY['driverFirstName','leg','readyWindow','vehicle'])
      OR EXISTS(SELECT 1 FROM jsonb_each(n.params) kv WHERE jsonb_typeof(kv.value)<>'string' OR length(kv.value#>>'{}')>1000
        OR (kv.value#>>'{}') ~ E'[\n\r]')
      OR n.params->>'leg' NOT IN ('outbound','return') THEN RETURN; END IF;
  END IF;
  SELECT array_agg(assignment_id ORDER BY assignment_id) INTO assignment_ids
    FROM public.dispatch_notice_assignment WHERE tenant_id=l.tenant_id AND source_outbox_id=l.job_id;
  SELECT array_agg(DISTINCT r.driver_person_id ORDER BY r.driver_person_id) INTO drivers
    FROM public.dispatch_notice_assignment a JOIN public.dispatch_route r ON r.tenant_id=a.tenant_id AND r.route_id=a.route_id
    WHERE a.tenant_id=l.tenant_id AND a.source_outbox_id=l.job_id;
  SELECT array_agg(DISTINCT id ORDER BY id) INTO profile_ids FROM unnest(l.about_person_ids||drivers) id;
  IF coalesce(cardinality(profile_ids),0)=0 THEN RETURN; END IF;
  PERFORM 1 FROM public.people_profile WHERE tenant_id=l.tenant_id AND person_id=ANY(profile_ids) ORDER BY person_id FOR SHARE;
  SELECT jsonb_agg(jsonb_build_object('personId',person_id::text,'givenName',given_name) ORDER BY person_id)
    INTO profiles FROM public.people_profile WHERE tenant_id=l.tenant_id AND person_id=ANY(profile_ids);
  IF jsonb_array_length(profiles) IS DISTINCT FROM cardinality(profile_ids) THEN RETURN; END IF;
  SELECT jsonb_agg(jsonb_build_object('assignmentId',a.assignment_id::text,'routeId',a.route_id::text,
    'requestId',a.request_id::text,'direction',a.direction,'linkedPlanId',x.plan_id::text,
    'linkedPlanRevision',x.plan_revision::text,'driverId',r.driver_person_id::text,'active',a.active,
    'people',(SELECT jsonb_agg(jsonb_build_object('personId',ap.person_id::text,'active',ap.active) ORDER BY ap.person_id)
      FROM public.dispatch_assignment_person ap WHERE ap.tenant_id=a.tenant_id AND ap.assignment_id=a.assignment_id)) ORDER BY a.assignment_id)
    INTO assignments FROM public.dispatch_notice_assignment x
    JOIN public.dispatch_assignment_leg a ON a.tenant_id=x.tenant_id AND a.assignment_id=x.assignment_id AND a.route_id=x.route_id
    JOIN public.dispatch_route r ON r.tenant_id=a.tenant_id AND r.route_id=a.route_id AND r.plan_id=x.plan_id
    WHERE x.tenant_id=l.tenant_id AND x.source_outbox_id=l.job_id;
  IF jsonb_array_length(assignments) IS DISTINCT FROM cardinality(assignment_ids) THEN RETURN; END IF;
  notice:=jsonb_build_object('tenantId',n.tenant_id::text,'sourceOutboxId',n.outbox_id::text,'occurrenceId',n.occurrence_id::text,
    'occurrenceRevision',n.occurrence_revision::text,'planId',n.plan_id::text,'planRevision',p.plan_revision::text,
    'recipientPersonId',n.recipient_person_id::text,'recipientAudience',n.recipient_audience,
    'contactRevision',n.contact_revision,'consentRevision',n.consent_revision,'recipientAuthorityRevision',n.recipient_authority_revision,
    'template',n.template,'templateVersion',n.template_version,'locale',n.locale,'purpose',n.purpose,
    'params',n.params,'logicalKey',n.logical_key,'expiresAt',n.expires_at,'changeClass',n.change_class);
  -- Each value here is independently read from the stored outbox whitelist;
  -- recipient/member/time qualification still belongs to the genuine consumer.
  outbox_notice:=jsonb_build_object('tenantId',b.payload->>'tenantId','sourceOutboxId',b.payload->>'outboxId',
    'occurrenceId',b.payload->>'occurrenceId','occurrenceRevision',b.payload->>'occurrenceRevision',
    'planId',b.payload->>'planId','planRevision',b.payload->>'planRevision',
    'recipientPersonId',b.payload->>'recipientPersonId','recipientAudience',b.payload->>'recipientAudience',
    'contactRevision',b.payload->>'contactRevision','consentRevision',b.payload->>'consentRevision',
    'recipientAuthorityRevision',b.payload->>'recipientAuthorityRevision','template',b.payload->>'template',
    'templateVersion',b.payload->>'templateVersion','locale',b.payload->>'locale','purpose',b.payload->>'purpose',
    'params',b.payload->'params','logicalKey',b.payload->>'logicalKey',
    'expiresAt',(b.payload->>'expiresAt')::timestamptz,'changeClass',b.payload->>'changeClass');
  IF notice IS DISTINCT FROM outbox_notice THEN RETURN; END IF;
  current_l:=public.seats_checked_publication_worker_lease(p_tenant,p_source,p_lease,p_holder,encode(public.digest(p_token,'sha256'),'hex'),p_revision);
  now_at:=clock_timestamp();
  IF current_l.lease_id IS NULL OR current_l.revision<>l.revision OR current_l.lease_until<>l.lease_until OR now_at>=l.lease_until
    OR (n.expires_at IS NOT NULL AND now_at>=n.expires_at) THEN RETURN; END IF;
  RETURN QUERY SELECT jsonb_build_object('notice',notice,'outboxNotice',outbox_notice,
    'eventType',b.payload->>'eventType','messagingPurpose',b.payload->>'messagingPurpose',
    'permittedPersonIds',to_jsonb(l.permitted_person_ids),'recipientKind',b.payload->>'recipientKind',
    'currentOccurrenceRevision',o.revision::text,'currentPlanRevision',o.publication_revision::text,
    'previousPlanRevision',q.previous_plan_revision::text,'occurrenceStatus',o.status,
    'assignments',assignments,'aboutPersonIds',to_jsonb(l.about_person_ids),'displayedSubjectIds',to_jsonb(l.about_person_ids),
    'outboxAssignmentIds',b.payload->'assignmentIds','outboxAboutPersonIds',b.payload->'aboutPersonIds',
    'outboxDisplayedSubjectIds',b.payload->'displayedSubjectIds','profiles',profiles,
    'validUntil',l.lease_until,'databaseNow',now_at);
END;
$body$;
ALTER FUNCTION public.seats_read_publication_origin(uuid,uuid,uuid,text,text,bigint) OWNER TO seats_publication_worker;
REVOKE ALL ON FUNCTION public.seats_read_publication_origin(uuid,uuid,uuid,text,text,bigint) FROM PUBLIC,seats_app;
GRANT EXECUTE ON FUNCTION public.seats_read_publication_origin(uuid,uuid,uuid,text,text,bigint) TO seats_worker;
