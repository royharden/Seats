-- Writer-side controls only. Run with psql -X against an EMPTY disposable DB.
-- No role creation, permanent grants, queue writes or external connections.
\set ON_ERROR_STOP on
BEGIN ISOLATION LEVEL READ COMMITTED;
SET LOCAL plpgsql.check_asserts=on;
CREATE TABLE public.domain_outbox(tenant_id uuid, outbox_id uuid, intent text, payload jsonb,
 PRIMARY KEY(tenant_id,outbox_id));
CREATE TABLE public.event_timer(tenant_id uuid, source_outbox_id uuid, occurrence_id uuid, revision integer,
 clock_id text, due_at timestamptz, expires_at timestamptz, state text,
 PRIMARY KEY(tenant_id,occurrence_id,revision,clock_id));
\ir proposed-calendar-timer-job-origin.sql
DO $$
DECLARE t uuid:=gen_random_uuid(); b uuid:=gen_random_uuid(); o uuid:=gen_random_uuid();
 j uuid:=gen_random_uuid(); g uuid:=gen_random_uuid(); successor uuid:=gen_random_uuid();
 due_time timestamptz:=date_trunc('milliseconds',clock_timestamp()); end_time timestamptz:=due_time+interval '1 hour';
 digest bytea:=sha256(decode(repeat('aa',32),'hex'));
BEGIN
 INSERT INTO public.domain_outbox VALUES(t,b,'calendar.event_create',
   jsonb_build_object('kind','one_off','occurrenceId',o,'occurrenceRevision',1));
 INSERT INTO public.event_timer VALUES(t,b,o,1,'publish',due_time,end_time,'pending');
 BEGIN
   INSERT INTO public.calendar_timer_job VALUES(j,t,b,o,1,'calendar.event_create','calendar.timer_due','publish',due_time+interval '1 second',end_time);
   RAISE EXCEPTION 'fixture accepted wrong instant';
 EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'calendar timer mismatch' THEN RAISE; END IF; END;
 INSERT INTO public.calendar_timer_job VALUES(j,t,b,o,1,'calendar.event_create','calendar.timer_due','publish',due_time,end_time);
 BEGIN
   UPDATE public.calendar_timer_job SET clock_id='driver_ask' WHERE job_id=j;
   RAISE EXCEPTION 'fixture accepted remap';
 EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'calendar job records are immutable' THEN RAISE; END IF; END;
 BEGIN
   INSERT INTO public.calendar_timer_job SELECT gen_random_uuid(),tenant_id,source_outbox_id,occurrence_id,
     revision,source_topic,topic,clock_id,due_at,expires_at FROM public.calendar_timer_job WHERE job_id=j;
   RAISE EXCEPTION 'fixture accepted second job for same key';
 EXCEPTION WHEN unique_violation THEN NULL; END;
 INSERT INTO public.calendar_timer_job_grant VALUES(g,j,digest,end_time);
 BEGIN
   INSERT INTO public.calendar_timer_job_grant VALUES(successor,j,digest,end_time);
   RAISE EXCEPTION 'fixture accepted concurrent holder';
 EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'calendar attempt unavailable' THEN RAISE; END IF; END;
 INSERT INTO public.calendar_timer_job_revocation VALUES(g);
 BEGIN
   DELETE FROM public.calendar_timer_job_revocation WHERE grant_id=g;
   RAISE EXCEPTION 'fixture removed revocation';
 EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'calendar job records are immutable' THEN RAISE; END IF; END;
 INSERT INTO public.calendar_timer_job_grant VALUES(successor,j,digest,end_time);
 ASSERT (SELECT count(*)=1 FROM public.calendar_timer_job_grant a WHERE job_id=j AND NOT EXISTS
   (SELECT FROM public.calendar_timer_job_revocation r WHERE r.grant_id=a.grant_id));
END $$;
ROLLBACK;
