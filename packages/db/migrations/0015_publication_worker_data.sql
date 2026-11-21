-- INT8/D62 DATA only. Requires exact reviewed/reconciled0014 source+lease layer.
-- Use canonical per-file BEGIN/COMMIT migration; no application/mount is implied.
-- No permission/receiving/route/timing result, provider action or invented TTL.
DO $guard$
BEGIN
  IF to_regprocedure('public.seats_checked_publication_worker_lease(uuid,uuid,uuid,text,text,bigint)') IS NULL THEN
    RAISE EXCEPTION 'publication source/lease prerequisite absent';
  END IF;
END;
$guard$;

GRANT SELECT ON public.dispatch_proposal,public.people_profile,public.guardian_link,
  public.household_member,public.household,public.contact_point,public.text_consent,
  public.tenant TO seats_publication_worker;
-- PostgreSQL row-lock privilege only, on the private NOLOGIN function owner.
-- Fixed functions below never update any of these canonical source relations.
GRANT UPDATE(tenant_id) ON public.dispatch_proposal,public.people_profile,public.guardian_link,
  public.household_member,public.household,public.contact_point,public.text_consent,
  public.tenant TO seats_publication_worker;

CREATE FUNCTION public.seats_read_publication_origin(p_tenant uuid,p_source uuid,p_lease uuid,p_token text,p_holder text,p_revision bigint)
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
  -- Real storage gap:0013 notice has no independent change_class or own
  -- occurrence_revision column. Never manufacture a second witness by copying
  -- those fields from the outbox into both projections. Changed notices and an
  -- unreconstructible occurrence revision HOLD for a later real writer/storage
  -- reconciliation. This does not waive the required changed/cancellation scope.
  IF n.purpose='changed_assignment' OR l.change_class IS NOT NULL
    OR b.payload->>'occurrenceRevision' IS DISTINCT FROM q.occurrence_revision::text THEN RETURN; END IF;
  IF n.contact_revision !~ '^[1-9][0-9]*$' OR n.consent_revision !~ '^[1-9][0-9]*$'
    OR n.recipient_authority_revision !~ '^[1-9][0-9]*$' OR n.template_version !~ '^[1-9][0-9]*$' THEN RETURN; END IF;
  -- Preserve the exact stored params only when their closed projection contains
  -- the declared display fields. No whole payload/profile/config/address return.
  IF jsonb_typeof(n.params)<>'object' THEN RETURN; END IF;
  SELECT array_agg(key ORDER BY key) INTO param_keys FROM jsonb_object_keys(n.params) key;
  IF (n.recipient_audience='driver' AND param_keys IS DISTINCT FROM ARRAY['firstNames','leg','signInUrl','stops'])
    OR (n.recipient_audience='requester' AND param_keys IS DISTINCT FROM ARRAY['driverFirstName','leg','readyWindow','vehicle'])
    OR EXISTS(SELECT 1 FROM jsonb_each(n.params) kv WHERE jsonb_typeof(kv.value)<>'string' OR length(kv.value#>>'{}')>1000
      OR (kv.value#>>'{}') ~ E'[\n\r]')
    OR n.params->>'leg' NOT IN ('outbound','return') THEN RETURN; END IF;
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
    'occurrenceRevision',q.occurrence_revision::text,'planId',n.plan_id::text,'planRevision',p.plan_revision::text,
    'recipientPersonId',n.recipient_person_id::text,'recipientAudience',n.recipient_audience,
    'contactRevision',n.contact_revision,'consentRevision',n.consent_revision,'recipientAuthorityRevision',n.recipient_authority_revision,
    'template',n.template,'templateVersion',n.template_version,'locale',n.locale,'purpose',n.purpose,
    'params',n.params,'logicalKey',n.logical_key,'expiresAt',n.expires_at,'changeClass',NULL);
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

-- Narrow DATA frame consumed by D59 readPublicationRecipientFacts and the one
-- canonical facts004 planNoticesFromFacts algorithm. No new own/guardian/household
-- decision algorithm exists in this SQL. A selected phone is ephemeral internal
-- planner input only, never an HTTP/queue/receipt or origin projection.
CREATE FUNCTION public.seats_read_publication_recipient_facts(p_tenant uuid,p_source uuid,p_lease uuid,p_token text,p_holder text,p_revision bigint)
RETURNS TABLE(tenant_id uuid,job_id uuid,occurrence_id uuid,recipient_person_id uuid,recipient_audience text,about_person_ids uuid[],
  revision bigint,valid_until timestamptz,database_now timestamptz,contact_revision text,consent_revision text,
  recipient_authority_revision text,local_today text,timezone text,facts jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $body$
DECLARE
  l public.messaging_worker_lease%ROWTYPE; current_l public.messaging_worker_lease%ROWTYPE;
  n public.dispatch_publication_notice%ROWTYPE; c public.contact_point%ROWTYPE; t public.text_consent%ROWTYPE;
  member_revision bigint; zone text; before_at timestamptz; now_at timestamptz; on_date text;
  subject_ids uuid[]; profile_ids uuid[]; subject_id uuid; recipient_household uuid; subject_household uuid;
  profiles jsonb; subject_frames jsonb:='[]'::jsonb; guardians jsonb; members jsonb; frame jsonb;
  accepted boolean; past_accepted boolean; contact_ties bigint;
BEGIN
  IF p_token IS NULL OR p_token !~ '^[0-9a-f]{64}$' OR p_revision IS NULL OR p_revision<1 THEN RETURN; END IF;
  l:=public.seats_checked_publication_worker_lease(p_tenant,p_source,p_lease,p_holder,encode(public.digest(p_token,'sha256'),'hex'),p_revision);
  IF l.lease_id IS NULL THEN RETURN; END IF;
  SELECT stored_notice.* INTO n FROM public.dispatch_publication_notice stored_notice
    WHERE stored_notice.tenant_id=l.tenant_id AND stored_notice.outbox_id=l.job_id FOR SHARE;
  SELECT x.timezone INTO zone FROM public.tenant x WHERE x.tenant_id=l.tenant_id FOR SHARE;
  IF zone IS NULL OR btrim(zone)='' THEN RETURN; END IF;
  before_at:=clock_timestamp(); on_date:=to_char((before_at AT TIME ZONE zone)::date,'YYYY-MM-DD');
  subject_ids:=CASE WHEN l.recipient_audience='driver' THEN ARRAY[l.recipient_person_id] ELSE l.about_person_ids END;
  SELECT array_agg(DISTINCT id ORDER BY id) INTO profile_ids FROM unnest(subject_ids||ARRAY[l.recipient_person_id]) id;
  IF coalesce(cardinality(subject_ids),0)=0 OR coalesce(cardinality(profile_ids),0)=0 THEN RETURN; END IF;
  PERFORM 1 FROM public.people_profile x WHERE x.tenant_id=l.tenant_id AND x.person_id=ANY(profile_ids) ORDER BY x.person_id FOR SHARE;
  -- Exact selected source rows only; no tenant roster or another recipient's
  -- contact. Empty arrays below mean these actual scoped queries found no edge;
  -- missing privileges/SQL failures are never caught and changed to emptiness.
  PERFORM 1 FROM public.guardian_link g WHERE g.tenant_id=l.tenant_id AND g.adult_id=l.recipient_person_id
    AND g.minor_id=ANY(subject_ids) AND g.state IN ('accepted','removed','disputed') ORDER BY g.link_id FOR SHARE;
  PERFORM 1 FROM public.household_member h WHERE h.tenant_id=l.tenant_id AND h.person_id=ANY(profile_ids)
    ORDER BY h.person_id,h.household_id FOR SHARE;
  PERFORM 1 FROM public.household h WHERE h.tenant_id=l.tenant_id AND h.household_id IN
    (SELECT hm.household_id FROM public.household_member hm WHERE hm.tenant_id=l.tenant_id AND hm.person_id=ANY(profile_ids) AND hm.left_on IS NULL)
    ORDER BY h.household_id FOR SHARE;
  PERFORM 1 FROM public.contact_point x WHERE x.tenant_id=l.tenant_id AND x.person_id=l.recipient_person_id
    AND x.kind='phone' AND x.state IN ('verified','unverified') ORDER BY x.contact_id FOR SHARE;
  SELECT x.* INTO c FROM public.contact_point x WHERE x.tenant_id=l.tenant_id AND x.person_id=l.recipient_person_id
    AND x.kind='phone' AND x.state IN ('verified','unverified')
    ORDER BY (x.state='verified') DESC,x.sign_in DESC,x.created_at DESC LIMIT 1;
  IF c.contact_id IS NULL THEN RETURN; END IF;
  SELECT count(*) INTO contact_ties FROM public.contact_point x WHERE x.tenant_id=l.tenant_id AND x.person_id=l.recipient_person_id
    AND x.kind='phone' AND x.state IN ('verified','unverified') AND (x.state='verified')=(c.state='verified')
    AND x.sign_in=c.sign_in AND x.created_at=c.created_at;
  IF contact_ties<>1 OR c.value !~ '^\+[1-9][0-9]{6,14}$' THEN RETURN; END IF;
  SELECT x.* INTO t FROM public.text_consent x WHERE x.tenant_id=l.tenant_id AND x.person_id=l.recipient_person_id AND x.phone=c.value FOR SHARE;
  SELECT x.revision INTO member_revision FROM public.membership x WHERE x.tenant_id=l.tenant_id AND x.person_id=l.recipient_person_id
    AND 'member'=ANY(x.capabilities) FOR SHARE;
  -- Refuse a changed selected contact before exposing its new number. Actual
  -- consent/language/channel status is still calculated by the canonical planner.
  IF t.person_id IS NULL OR member_revision IS NULL OR c.revision::text IS DISTINCT FROM n.contact_revision
    OR t.revision::text IS DISTINCT FROM n.consent_revision OR member_revision::text IS DISTINCT FROM n.recipient_authority_revision THEN RETURN; END IF;
  SELECT jsonb_agg(jsonb_build_object('personId',x.person_id::text,'givenName',x.given_name,
    'birthDate',to_char(x.birth_date,'YYYY-MM-DD'),'accountState',x.account_state,
    'messageLanguage',x.message_language,'householdNotices',x.household_notices) ORDER BY x.person_id)
    INTO profiles FROM public.people_profile x WHERE x.tenant_id=l.tenant_id AND x.person_id=ANY(profile_ids);
  IF jsonb_array_length(profiles) IS DISTINCT FROM cardinality(profile_ids) THEN RETURN; END IF;
  IF (SELECT count(*) FROM public.household_member h WHERE h.tenant_id=l.tenant_id AND h.person_id=l.recipient_person_id AND h.left_on IS NULL)>1 THEN RETURN; END IF;
  SELECT h.household_id INTO recipient_household FROM public.household_member h
    WHERE h.tenant_id=l.tenant_id AND h.person_id=l.recipient_person_id AND h.left_on IS NULL;
  FOREACH subject_id IN ARRAY subject_ids LOOP
    IF (SELECT count(*) FROM public.guardian_link g WHERE g.tenant_id=l.tenant_id AND g.minor_id=subject_id
      AND g.adult_id=l.recipient_person_id AND g.state='accepted')>1 THEN RETURN; END IF;
    SELECT coalesce(jsonb_agg(jsonb_build_object('adultId',g.adult_id::text,'noticesOn',g.notices_on) ORDER BY g.adult_id),'[]'::jsonb)
      INTO guardians FROM public.guardian_link g WHERE g.tenant_id=l.tenant_id AND g.minor_id=subject_id AND g.adult_id=l.recipient_person_id AND g.state='accepted';
    IF (SELECT count(*) FROM public.household_member h WHERE h.tenant_id=l.tenant_id AND h.person_id=subject_id AND h.left_on IS NULL)>1 THEN RETURN; END IF;
    subject_household:=NULL;
    SELECT h.household_id INTO subject_household FROM public.household_member h
      WHERE h.tenant_id=l.tenant_id AND h.person_id=subject_id AND h.left_on IS NULL;
    members:='[]'::jsonb;
    IF subject_household IS NOT NULL AND subject_household=recipient_household THEN
      -- Raw state/history facts only. Age, own/guardian precedence, former-
      -- guardian and mute decisions remain the ONE canonical pure algorithm.
      SELECT coalesce(bool_or(g.state='accepted'),false),
        coalesce(bool_or(g.state IN ('removed','disputed') AND g.accepted_at IS NOT NULL),false)
        INTO accepted,past_accepted FROM public.guardian_link g WHERE g.tenant_id=l.tenant_id AND g.adult_id=l.recipient_person_id
          AND g.minor_id=subject_id AND g.state IN ('accepted','removed','disputed');
      members:=jsonb_build_array(jsonb_build_object('personId',l.recipient_person_id::text,
        'guardianHistory',jsonb_build_object('accepted',accepted,'pastAcceptance',past_accepted)));
    END IF;
    subject_frames:=subject_frames||jsonb_build_array(jsonb_build_object('personId',subject_id::text,'guardians',guardians,'householdMembers',members));
  END LOOP;
  frame:=jsonb_build_object('on',on_date,'riderIds',to_jsonb(subject_ids),
    'scope',jsonb_build_object('kind','selected-recipient','personId',l.recipient_person_id::text),
    'profiles',profiles,'subjects',subject_frames,
    'texts',jsonb_build_array(jsonb_build_object('personId',l.recipient_person_id::text,'phone',c.value,'consent',t.state)));
  current_l:=public.seats_checked_publication_worker_lease(p_tenant,p_source,p_lease,p_holder,encode(public.digest(p_token,'sha256'),'hex'),p_revision);
  now_at:=clock_timestamp();
  IF current_l.lease_id IS NULL OR current_l.revision<>l.revision OR current_l.lease_until<>l.lease_until
    OR now_at<before_at OR now_at>=l.lease_until OR (n.expires_at IS NOT NULL AND now_at>=n.expires_at)
    OR to_char((now_at AT TIME ZONE zone)::date,'YYYY-MM-DD')<>on_date THEN RETURN; END IF;
  RETURN QUERY SELECT l.tenant_id,l.job_id,l.occurrence_id,l.recipient_person_id,l.recipient_audience,l.about_person_ids,
    l.revision,l.lease_until,now_at,c.revision::text,t.revision::text,member_revision::text,on_date,zone,frame;
END;
$body$;
ALTER FUNCTION public.seats_read_publication_recipient_facts(uuid,uuid,uuid,text,text,bigint) OWNER TO seats_publication_worker;
REVOKE ALL ON FUNCTION public.seats_read_publication_recipient_facts(uuid,uuid,uuid,text,text,bigint) FROM PUBLIC,seats_app;
GRANT EXECUTE ON FUNCTION public.seats_read_publication_recipient_facts(uuid,uuid,uuid,text,text,bigint) TO seats_worker;
