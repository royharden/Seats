-- Target control only. RV/INT supplies two known independent sessions and a
-- frozen, nonempty synthetic prefix. Use a dedicated psql connection logged
-- in as the actual restricted app role after separate installation/ACL review.
-- Required psql -v inputs: own_session,own_user,former_session,former_user,
-- ward,other_ward,subject,account,epoch,version,mark,expected_revisions.
-- expected_revisions is independent fixture JSON after expiration redaction.
-- Use a fixture with an allowed own leg, a later tombstone and a scrubbed
-- pickup. Run a separate control at rollover with the prior date.
\set ON_ERROR_STOP on
BEGIN ISOLATION LEVEL READ COMMITTED;
SELECT set_config('seats_probe.own_session', :'own_session', true),
 set_config('seats_probe.own_user', :'own_user', true),
 set_config('seats_probe.former_session', :'former_session', true),
 set_config('seats_probe.former_user', :'former_user', true),
 set_config('seats_probe.ward', :'ward', true),set_config('seats_probe.other_ward', :'other_ward', true),
 set_config('seats_probe.subject', :'subject', true),set_config('seats_probe.account', :'account', true),
 set_config('seats_probe.epoch', :'epoch', true),set_config('seats_probe.version', :'version', true),
 set_config('seats_probe.mark', :'mark', true),set_config('seats_probe.expected', :'expected_revisions', true);
DO $probe$
DECLARE s uuid:=current_setting('seats_probe.own_session')::uuid; u uuid:=current_setting('seats_probe.own_user')::uuid;
 w uuid:=current_setting('seats_probe.ward')::uuid; b uuid:=current_setting('seats_probe.subject')::uuid;
 a uuid:=current_setting('seats_probe.account')::uuid; e uuid:=current_setting('seats_probe.epoch')::uuid;
 v integer:=current_setting('seats_probe.version')::integer; m bigint:=current_setting('seats_probe.mark')::bigint;
 d date:=(clock_timestamp() AT TIME ZONE 'America/New_York')::date;
 expected jsonb:=current_setting('seats_probe.expected')::jsonb; got record;
BEGIN
 IF current_user<>'seats_app' OR session_user<>current_user OR jsonb_array_length(expected)<1
    THEN RAISE EXCEPTION 'unqualified control fixture'; END IF;
 SELECT * INTO STRICT got FROM public.seats_read_retained_own_leg_revisions(s,u,w,b,a,d,e,v,m);
 IF (got.tenant_id,got.subject_id,got.account_id,got.read_date,got.source_epoch,got.policy_version,got.watermark,got.complete_through,
     got.revision_count,got.revisions)
    IS DISTINCT FROM (w,b,a,d,e,v,m,m,jsonb_array_length(expected),expected) THEN RAISE EXCEPTION 'own prefix mismatch'; END IF;
 IF EXISTS(SELECT FROM public.seats_select_retained_own_history(current_setting('seats_probe.former_session')::uuid,
    current_setting('seats_probe.former_user')::uuid,w,b,a,d))
 OR EXISTS(SELECT FROM public.seats_select_retained_own_history(s,u,current_setting('seats_probe.other_ward')::uuid,b,a,d))
 OR EXISTS(SELECT FROM public.seats_select_retained_own_history(s,u,w,b,a,d-1))
 OR EXISTS(SELECT FROM public.seats_read_retained_own_leg_revisions(s,u,w,b,a,d,e,v,m-1))
 THEN RAISE EXCEPTION 'stale or unauthorized selection returned rows'; END IF;
END;
$probe$;
ROLLBACK;
