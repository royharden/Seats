-- Unnumbered calendar origin proposal. The selected dispatcher inserts the job
-- from its committed outbox/timer, then issues a separate grant for an actual
-- delivery attempt. Only its private worker handoff carries the random 256-bit
-- holder secret. Neither a queued job ID nor a tenant setting is a grant.
CREATE TABLE public.calendar_timer_job (
  job_id uuid PRIMARY KEY, tenant_id uuid NOT NULL, source_outbox_id uuid NOT NULL,
  occurrence_id uuid NOT NULL, revision integer NOT NULL CHECK (revision > 0),
  source_topic text NOT NULL CHECK (source_topic IN ('calendar.event_create','calendar.event_revise','calendar.event_cancel')),
  topic text NOT NULL, clock_id text, due_at timestamptz, expires_at timestamptz,
  FOREIGN KEY (tenant_id, source_outbox_id) REFERENCES public.domain_outbox (tenant_id, outbox_id),
  FOREIGN KEY (tenant_id, occurrence_id, revision, clock_id)
    REFERENCES public.event_timer (tenant_id, occurrence_id, revision, clock_id),
  UNIQUE (tenant_id, occurrence_id, revision, clock_id),
  CHECK ((topic=source_topic AND job_id=source_outbox_id AND clock_id IS NULL AND due_at IS NULL AND expires_at IS NULL)
    OR (topic='calendar.timer_due' AND source_topic<>'calendar.event_cancel' AND job_id<>source_outbox_id
       AND clock_id IS NOT NULL AND due_at IS NOT NULL AND expires_at IS NOT NULL AND due_at<expires_at
       AND date_trunc('milliseconds',due_at)=due_at AND date_trunc('milliseconds',expires_at)=expires_at))
);
CREATE TABLE public.calendar_timer_job_grant (
  grant_id uuid PRIMARY KEY, job_id uuid NOT NULL REFERENCES public.calendar_timer_job,
  holder_digest bytea NOT NULL CHECK (octet_length(holder_digest)=32),
  valid_until timestamptz NOT NULL CHECK (isfinite(valid_until))
);
CREATE TABLE public.calendar_timer_job_revocation (
  grant_id uuid PRIMARY KEY REFERENCES public.calendar_timer_job_grant
);

-- Take the 0009 mutex BEFORE row locks for every issuer/revoker. A new grant
-- has a distinct attempt identity. Existing mappings and revocations never change.
CREATE FUNCTION public.seats_calendar_job_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'calendar job records are immutable'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('seats-current-authority-v1',0));
  RETURN NULL;
END $$;
CREATE TRIGGER calendar_job_guard BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.calendar_timer_job
 FOR EACH STATEMENT EXECUTE FUNCTION public.seats_calendar_job_guard();
CREATE TRIGGER calendar_grant_guard BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.calendar_timer_job_grant
 FOR EACH STATEMENT EXECUTE FUNCTION public.seats_calendar_job_guard();
CREATE TRIGGER calendar_revocation_guard BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.calendar_timer_job_revocation
 FOR EACH STATEMENT EXECUTE FUNCTION public.seats_calendar_job_guard();

CREATE FUNCTION public.seats_validate_calendar_job() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM public.domain_outbox b WHERE b.tenant_id=NEW.tenant_id AND b.outbox_id=NEW.source_outbox_id
     AND b.intent=NEW.source_topic AND b.payload->>'kind'='one_off' AND b.payload->>'occurrenceId'=NEW.occurrence_id::text
     AND b.payload->>'occurrenceRevision'=NEW.revision::text) THEN RAISE EXCEPTION 'calendar source mismatch'; END IF;
  IF NEW.topic='calendar.timer_due' AND NOT EXISTS (SELECT FROM public.event_timer e WHERE e.tenant_id=NEW.tenant_id
     AND e.source_outbox_id=NEW.source_outbox_id AND e.occurrence_id=NEW.occurrence_id AND e.revision=NEW.revision
     AND e.clock_id=NEW.clock_id AND e.due_at=NEW.due_at AND e.expires_at=NEW.expires_at AND e.state='pending'
     FOR SHARE OF e) THEN RAISE EXCEPTION 'calendar timer mismatch'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER calendar_job_validate BEFORE INSERT ON public.calendar_timer_job
 FOR EACH ROW EXECUTE FUNCTION public.seats_validate_calendar_job();

-- One live holder per exact job. Issuing a successor requires expiry or
-- explicit revocation of its predecessor while the statement mutex is held.
CREATE FUNCTION public.seats_validate_calendar_grant() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF current_setting('transaction_isolation')<>'read committed' OR NEW.valid_until<=clock_timestamp()
     OR EXISTS (SELECT FROM public.calendar_timer_job_grant a WHERE a.job_id=NEW.job_id
       AND a.valid_until>clock_timestamp() AND NOT EXISTS
       (SELECT FROM public.calendar_timer_job_revocation r WHERE r.grant_id=a.grant_id))
  THEN RAISE EXCEPTION 'calendar attempt unavailable'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER calendar_grant_validate BEFORE INSERT ON public.calendar_timer_job_grant
 FOR EACH ROW EXECUTE FUNCTION public.seats_validate_calendar_grant();

-- Only the restricted function owner needs table SELECT. INT binds its owner,
-- search path, worker EXECUTE and distinct trusted writers at adoption.
CREATE FUNCTION public.seats_current_calendar_job(j uuid,g uuid,proof text)
RETURNS SETOF jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF session_user<>'seats_worker' OR current_setting('transaction_isolation')<>'read committed'
     OR proof IS NULL OR proof !~ '^[0-9a-f]{64}$' THEN RETURN; END IF;
  PERFORM public.seats_lock_worker_authority();
  RETURN QUERY SELECT jsonb_build_object('jobId',s.job_id,'tenantId',s.tenant_id,'outboxId',s.source_outbox_id,
    'occurrenceId',s.occurrence_id,'revision',s.revision,'topic',s.topic,'sourceTopic',s.source_topic,
    'authorityRevision',a.grant_id,'validUntil',a.valid_until,'clockId',s.clock_id,
    'dueAt',to_char(s.due_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'expiresAt',to_char(s.expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
    FROM public.calendar_timer_job s JOIN public.calendar_timer_job_grant a USING(job_id)
    WHERE s.job_id=j AND a.grant_id=g AND a.holder_digest=sha256(decode(proof,'hex'))
      AND a.valid_until>clock_timestamp() AND NOT EXISTS
      (SELECT FROM public.calendar_timer_job_revocation r WHERE r.grant_id=a.grant_id);
END $$;
REVOKE ALL ON public.calendar_timer_job,public.calendar_timer_job_grant,public.calendar_timer_job_revocation FROM PUBLIC;
REVOKE ALL ON FUNCTION public.seats_current_calendar_job(uuid,uuid,text) FROM PUBLIC;

