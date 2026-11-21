-- INT-09. Unnumbered proposal. Install atomically only after qualification.
-- Dedicated externally provisioned NOLOGIN/NOBYPASSRLS owner. No app grants.
-- Missing private inputs raise undefined_function: the route rolls back
-- before its neutral refusal. Never synthesize a policy, head, or empty batch.
--
-- seats_history_private.lock_own_basis(session,user,tenant,subject,account):
-- canonical live history-own factor/ward/principal and attachment, locked
-- against all writers through commit. Return the five bound IDs and valid_until.
-- lock_display_head(tenant,subject): authoritative committed display stream and
-- projector checkpoint, identical epoch, with independent retained revision_count
-- and manifest_sha256 for the entire subject prefix including removals. The
-- producer signs off on the ordered event manifest encoded below independently
-- of the projected rows. Locks protect empty sets
-- and appends as well as existing rows. Return fields compared below.
-- lock_effective_policy(tenant,date): governed applicable decision, immutable
-- version, effective interval and RetentionConfig JSON. Lock effective selection
-- including future inserts until commit. Pair7 acceptance is outside this slice.
-- display_revisions(tenant,subject,epoch,watermark): immutable display/removal
-- facts with source event ID, kind and minimized rider payload. Each sequence
-- identifies one display-leg revision in this per-subject stream. Compaction
-- must preserve tombstones or change the epoch. No mutable dispatch backfill.

DO $qualified_owner$
BEGIN
 IF NOT EXISTS(SELECT FROM pg_catalog.pg_roles WHERE rolname='seats_retained_history_reader'
    AND NOT (rolsuper OR rolcanlogin OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication))
 OR EXISTS(SELECT FROM pg_catalog.pg_auth_members WHERE roleid='seats_retained_history_reader'::regrole
    OR member='seats_retained_history_reader'::regrole)
 THEN RAISE EXCEPTION 'retained history owner is unqualified'; END IF;
END;
$qualified_owner$;

CREATE FUNCTION public.seats_select_retained_own_history(
 p_session uuid,p_user uuid,p_tenant uuid,p_subject uuid,p_account uuid,p_date date
) RETURNS TABLE(tenant_id uuid,subject_id uuid,account_id uuid,read_date date,
 source_epoch uuid,policy_version integer,policy jsonb,watermark bigint,complete_through bigint)
LANGUAGE plpgsql VOLATILE STRICT SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE basis record; head record; decision record; attachment record;
BEGIN
 IF session_user <> 'seats_app' OR current_setting('transaction_isolation') <> 'read committed'
    OR p_date <> (clock_timestamp() AT TIME ZONE 'America/New_York')::date THEN RETURN; END IF;
 SELECT * INTO STRICT basis FROM seats_history_private.lock_own_basis(p_session,p_user,p_tenant,p_subject,p_account);
 IF (basis.session_id,basis.user_id,basis.tenant_id,basis.subject_id,basis.account_id)
   IS DISTINCT FROM (p_session,p_user,p_tenant,p_subject,p_account)
   OR basis.valid_until IS NULL OR NOT isfinite(basis.valid_until) THEN RETURN; END IF;
 SELECT * INTO STRICT attachment FROM public.seats_read_own_assisted_history_attachment(p_session,p_user,p_tenant,p_subject);
 IF (attachment.subject_id,attachment.account_id) IS DISTINCT FROM (p_subject,p_account) THEN RETURN; END IF;
 SELECT * INTO STRICT decision FROM seats_history_private.lock_effective_policy(p_tenant,p_date);
 SELECT * INTO STRICT head FROM seats_history_private.lock_display_head(p_tenant,p_subject);
 IF (head.tenant_id,head.subject_id) IS DISTINCT FROM (p_tenant,p_subject)
    OR head.source_epoch IS NULL OR head.projection_epoch IS DISTINCT FROM head.source_epoch
    OR head.watermark IS NULL OR head.watermark<0 OR head.complete_through IS DISTINCT FROM head.watermark
    OR head.manifest_sha256 IS NULL OR head.manifest_sha256 !~ '^[0-9a-f]{64}$'
    OR head.revision_count IS NULL OR head.revision_count<0 OR head.revision_count>head.watermark
    OR decision.tenant_id IS DISTINCT FROM p_tenant OR decision.decision_id IS NULL
    OR decision.version IS NULL OR decision.version<1 OR decision.effective_from IS NULL
    OR decision.effective_from>p_date OR decision.effective_until<=p_date
    OR jsonb_typeof(decision.config) IS DISTINCT FROM 'object'
    OR decision.config->'version' IS DISTINCT FROM to_jsonb(decision.version)
    OR decision.config->>'effectiveOn' IS DISTINCT FROM to_char(decision.effective_from,'YYYY-MM-DD')
    OR decision.config->>'aiPayloadPersistence' IS DISTINCT FROM 'disabled'
    OR jsonb_typeof(decision.config->'windows') IS DISTINCT FROM 'array' THEN RETURN; END IF;
 -- A duplicate malformed window must not disappear behind a WHERE filter.
 IF EXISTS (SELECT FROM (VALUES ('weekly-rows'),('pickup-snapshots')) required(id)
   CROSS JOIN LATERAL (
    SELECT count(*) AS total, count(*) FILTER (WHERE NOT (w ? 'hours')
      AND ((w ? 'days') <> (w ? 'calendarMonths'))
      AND jsonb_typeof(coalesce(w->'days',w->'calendarMonths'))='number'
      AND coalesce(w->>'days',w->>'calendarMonths') ~ '^[1-9][0-9]{0,8}$') AS usable
    FROM jsonb_array_elements(decision.config->'windows') w WHERE w->>'id'=required.id
   ) matches WHERE matches.total<>1 OR matches.usable<>1) THEN RETURN; END IF;
 IF clock_timestamp()>=basis.valid_until OR p_date<>(clock_timestamp() AT TIME ZONE 'America/New_York')::date THEN RETURN; END IF;
 RETURN QUERY SELECT p_tenant,p_subject,p_account,p_date,head.source_epoch,decision.version,
  decision.config,head.watermark,head.complete_through;
EXCEPTION WHEN no_data_found OR too_many_rows THEN RETURN;
END;
$fn$;
REVOKE ALL ON FUNCTION public.seats_select_retained_own_history(uuid,uuid,uuid,uuid,uuid,date) FROM PUBLIC,seats_app,seats_worker;
ALTER FUNCTION public.seats_select_retained_own_history(uuid,uuid,uuid,uuid,uuid,date) OWNER TO seats_retained_history_reader;

CREATE FUNCTION public.seats_read_retained_own_leg_revisions(
 p_session uuid,p_user uuid,p_tenant uuid,p_subject uuid,p_account uuid,p_date date,
 p_epoch uuid,p_version integer,p_watermark bigint
) RETURNS TABLE(tenant_id uuid,subject_id uuid,account_id uuid,read_date date,
 source_epoch uuid,policy_version integer,watermark bigint,complete_through bigint,revision_count integer,revisions jsonb)
LANGUAGE plpgsql VOLATILE STRICT SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE sel record; last_sel record; head record; batch jsonb; n integer; valid boolean; manifest text;
 pick_days integer; pick_months integer; weekly_days integer; weekly_months integer;
BEGIN
 SELECT * INTO STRICT sel FROM public.seats_select_retained_own_history(p_session,p_user,p_tenant,p_subject,p_account,p_date);
 IF (sel.source_epoch,sel.policy_version,sel.watermark) IS DISTINCT FROM (p_epoch,p_version,p_watermark) THEN RETURN; END IF;
 SELECT * INTO STRICT head FROM seats_history_private.lock_display_head(p_tenant,p_subject);
 IF (head.tenant_id,head.subject_id,head.source_epoch,head.projection_epoch,head.watermark,head.complete_through)
    IS DISTINCT FROM (p_tenant,p_subject,p_epoch,p_epoch,p_watermark,p_watermark) THEN RETURN; END IF;

 -- Use the same immutable registry version used by the TypeScript projector.
 -- Each window specifies exactly one whole-day or calendar-month duration.
 SELECT CASE WHEN w ? 'days' THEN (w->>'days')::integer END,
        CASE WHEN w ? 'calendarMonths' THEN (w->>'calendarMonths')::integer END
 INTO STRICT pick_days,pick_months FROM jsonb_array_elements(sel.policy->'windows') w
 WHERE w->>'id'='pickup-snapshots' AND NOT (w ? 'hours');
 SELECT CASE WHEN w ? 'days' THEN (w->>'days')::integer END,
        CASE WHEN w ? 'calendarMonths' THEN (w->>'calendarMonths')::integer END
 INTO STRICT weekly_days,weekly_months FROM jsonb_array_elements(sel.policy->'windows') w
 WHERE w->>'id'='weekly-rows' AND NOT (w ? 'hours');
 IF num_nonnulls(pick_days,pick_months)<>1 OR num_nonnulls(weekly_days,weekly_months)<>1
    OR coalesce(pick_days,pick_months)<1 OR coalesce(weekly_days,weekly_months)<1 THEN RETURN; END IF;

 -- Do not filter invalid rows away before certifying completeness.
 SELECT count(*)::integer,
   count(*)=count(DISTINCT r.sequence) AND count(*)=count(DISTINCT r.event_id)
   AND coalesce(bool_and(((r.tenant_id,r.subject_id,r.source_epoch) IS NOT DISTINCT FROM (p_tenant,p_subject,p_epoch)
    AND r.sequence BETWEEN 1 AND p_watermark AND r.leg_id IS NOT NULL AND r.event_id IS NOT NULL
    AND ((r.kind='removed' AND r.payload IS NULL) OR
     (r.kind='displayed' AND jsonb_typeof(r.payload)='object'
      AND r.payload->>'id'=r.leg_id::text AND r.payload->>'subjectId'=p_subject::text
      AND jsonb_typeof(r.payload->'sunday')='string'
      AND r.payload->>'sunday' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
      AND extract(isodow FROM (r.payload->>'sunday')::date)=7
      AND r.payload->>'direction' IN ('home','to the meeting')
      AND r.payload->>'annotation' IN ('assigned','driver no-show reported','with leaders')
      AND jsonb_typeof(r.payload->'householdId')='string'
      AND jsonb_typeof(r.payload->'driverFirstName')='string' AND jsonb_typeof(r.payload->'vehicle')='string'
      AND jsonb_typeof(r.payload->'pickupAddress') IN ('null','string')
      AND jsonb_typeof(r.payload->'requestedById') IN ('null','string')
      AND jsonb_typeof(r.payload->'requestedByFirstName') IN ('null','string')
      AND jsonb_typeof(r.payload->'lastShownAt')='string'
      AND r.payload->>'lastShownAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T.*(Z|[+-][0-9]{2}:[0-9]{2})$'
      AND isfinite((r.payload->>'lastShownAt')::timestamptz)
      AND (r.payload - ARRAY['id','subjectId','householdId','sunday','direction','lastShownAt',
          'driverFirstName','vehicle','pickupAddress','annotation','requestedById','requestedByFirstName'])='{}'::jsonb
      AND r.payload ?& ARRAY['id','subjectId','householdId','sunday','direction','lastShownAt',
          'driverFirstName','vehicle','pickupAddress','annotation','requestedById','requestedByFirstName']))) IS TRUE),true),
   coalesce(jsonb_agg(jsonb_build_object('tenantId',r.tenant_id,'subjectId',r.subject_id,'legId',r.leg_id,
    'sequence',r.sequence::text,'kind',CASE WHEN expired.weekly THEN 'removed' ELSE r.kind END,
    'leg',CASE WHEN expired.weekly THEN NULL WHEN expired.pickup THEN r.payload || '{"pickupAddress":null}'::jsonb
               ELSE r.payload END) ORDER BY r.sequence),'[]'::jsonb),
   encode(sha256(convert_to(coalesce(jsonb_agg(jsonb_build_array(r.tenant_id,r.subject_id,r.source_epoch,
     r.sequence::text,r.event_id,r.leg_id,r.kind,r.payload) ORDER BY r.sequence),'[]'::jsonb)::text,'UTF8')),'hex')
 INTO n,valid,batch,manifest FROM seats_history_private.display_revisions(p_tenant,p_subject,p_epoch,p_watermark) r
 CROSS JOIN LATERAL (SELECT (r.payload->>'sunday')::date AS service_day) d
 CROSS JOIN LATERAL (SELECT d.service_day + make_interval(months=>coalesce(weekly_months,0),days=>coalesce(weekly_days,0)) <= p_date
                           OR d.service_day>=p_date AS weekly,
                            d.service_day + make_interval(months=>coalesce(pick_months,0),days=>coalesce(pick_days,0)) <= p_date AS pickup) expired;
 IF manifest IS DISTINCT FROM head.manifest_sha256 OR n IS DISTINCT FROM head.revision_count OR valid IS DISTINCT FROM true THEN RETURN; END IF;
 SELECT * INTO STRICT last_sel FROM public.seats_select_retained_own_history(p_session,p_user,p_tenant,p_subject,p_account,p_date);
 IF to_jsonb(last_sel) IS DISTINCT FROM to_jsonb(sel) THEN RETURN; END IF;
 RETURN QUERY SELECT p_tenant,p_subject,p_account,p_date,p_epoch,p_version,p_watermark,p_watermark,n,batch;
EXCEPTION WHEN no_data_found OR too_many_rows OR datetime_field_overflow OR invalid_datetime_format
 OR invalid_text_representation OR numeric_value_out_of_range THEN RETURN;
END;
$fn$;
REVOKE ALL ON FUNCTION public.seats_read_retained_own_leg_revisions(uuid,uuid,uuid,uuid,uuid,date,uuid,integer,bigint)
 FROM PUBLIC,seats_app,seats_worker;
ALTER FUNCTION public.seats_read_retained_own_leg_revisions(uuid,uuid,uuid,uuid,uuid,date,uuid,integer,bigint)
 OWNER TO seats_retained_history_reader;
