-- Calendar-owned proposal after 0030; install only in one migration transaction.
-- Private callbacks for the worker's authorized, r1-validated outbox job, in the SAME Tx.
-- No login roles, role bindings, numbered migration, timer poller or provider effects.
CREATE TABLE public.event_timer (
  tenant_id uuid NOT NULL, occurrence_id uuid NOT NULL, revision integer NOT NULL CHECK (revision > 0),
  clock_id text NOT NULL CHECK (clock_id IN ('rider_ask','ordinary_close','publish','new_request_close','driver_ask','driver_offer_close')),
  source_outbox_id uuid NOT NULL, due_at timestamptz NOT NULL, expires_at timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','superseded','reserved')),
  reserved_at timestamptz,
  PRIMARY KEY (tenant_id, occurrence_id, revision, clock_id),
  FOREIGN KEY (tenant_id, occurrence_id, revision) REFERENCES public.one_off_event_revision(tenant_id, occurrence_id, revision),
  FOREIGN KEY (tenant_id, source_outbox_id) REFERENCES public.domain_outbox(tenant_id, outbox_id),
  CHECK (due_at < expires_at),
  CHECK ((state='reserved')=(reserved_at IS NOT NULL)),
  CHECK (reserved_at IS NULL OR (reserved_at>=due_at AND reserved_at<expires_at))
);
ALTER TABLE public.event_timer ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.event_timer FORCE ROW LEVEL SECURITY;
CREATE POLICY event_timer_tenant ON public.event_timer
 USING (tenant_id=nullif(current_setting('seats.tenant_id',true),'')::uuid)
 WITH CHECK (tenant_id=nullif(current_setting('seats.tenant_id',true),'')::uuid);
REVOKE ALL ON public.event_timer FROM PUBLIC;

-- Caller already holds r1's SHARE lock. Do not upgrade that lock: two consumers may
-- already hold SHARE simultaneously. All ledger writers use this same advisory lock.
CREATE FUNCTION public.seats_event_timer_schedule(t uuid,bid uuid,oid uuid,rev integer)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE src record;
BEGIN
 IF current_setting('transaction_isolation')<>'read committed' OR t IS NULL OR bid IS NULL OR oid IS NULL
    OR rev IS NULL OR rev<1 OR t IS DISTINCT FROM nullif(current_setting('seats.tenant_id',true),'')::uuid
 THEN RAISE EXCEPTION 'event timer scope unavailable'; END IF;
 PERFORM 1 FROM public.occurrence WHERE tenant_id=t AND occurrence_id=oid AND kind='one_off' FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'event timer occurrence unavailable'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('seats:event-timer:'||t::text||':'||oid::text,0));
 -- Fresh statement after the wait. Match receipt, history and materialized event, not a queue payload.
 SELECT b.intent,b.payload,r.result,o.status INTO STRICT src
 FROM public.domain_outbox b JOIN public.occurrence o ON o.tenant_id=b.tenant_id AND o.occurrence_id=oid
 JOIN public.one_off_event_revision h ON h.tenant_id=t AND h.occurrence_id=oid AND h.revision=rev
 JOIN public.one_off_event e ON e.tenant_id=t AND e.occurrence_id=oid
 JOIN public.command_receipt r ON r.tenant_id=t AND r.command_id=b.command_id AND r.actor_id=h.recorded_by
 WHERE b.tenant_id=t AND b.outbox_id=bid AND b.payload->>'kind'='one_off' AND o.kind='one_off'
   AND o.revision=rev AND o.status=h.status AND h.preview_digest=e.preview_digest AND h.draft=e.draft
   AND b.payload->>'occurrenceId'=oid::text AND b.payload->>'occurrenceRevision'=rev::text
   AND b.payload->>'actorId'=h.recorded_by::text AND b.created_at=h.recorded_at AND r.created_at=h.recorded_at
   AND b.payload->'invalidatePreviousRevision'=CASE WHEN rev=1 THEN 'null'::jsonb ELSE to_jsonb(rev-1) END
   AND r.committed_version=rev AND r.result->>'family'='committed' AND r.result->>'kind'='one_off_event'
   AND r.result->>'occurrenceId'=oid::text AND r.result->>'committedVersion'=rev::text
   AND r.result->>'inputVersion'=b.payload->>'inputVersion';
 IF src.status='cancelled' AND rev>1 AND src.intent='calendar.event_cancel'
    AND NOT (src.payload ? 'schedule') AND NOT (src.result ? 'tuple') THEN RETURN NULL; END IF;
 IF src.status<>'scheduled' OR src.intent IS DISTINCT FROM
    (CASE WHEN rev=1 THEN 'calendar.event_create' ELSE 'calendar.event_revise' END)
    OR jsonb_typeof(src.payload->'schedule') IS DISTINCT FROM 'object'
    OR src.payload->'schedule' IS DISTINCT FROM src.result->'tuple'
 THEN RAISE EXCEPTION 'event timer schedule unavailable'; END IF;
 RETURN src.result->'tuple';
END $$;

CREATE FUNCTION public.seats_event_timer_reconcile(t uuid,bid uuid,oid uuid,rev integer)
RETURNS void LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE schedule jsonb; cutoff timestamptz; c record; prior public.event_timer%ROWTYPE;
BEGIN
 schedule:=public.seats_event_timer_schedule(t,bid,oid,rev);
 UPDATE public.event_timer SET state='superseded' WHERE tenant_id=t AND occurrence_id=oid AND state='pending'
   AND (revision<rev OR (revision=rev AND schedule IS NULL));
 IF schedule IS NULL THEN RETURN; END IF;
 cutoff:=(schedule->>'startsAt')::timestamptz;
 FOR c IN SELECT k,v::timestamptz AS due FROM (VALUES
    ('rider_ask',schedule->>'requestOpensAt'), ('ordinary_close',schedule->>'confirmationClosesAt'),
    ('publish',schedule->>'publishAt'), ('new_request_close',schedule->>'requestClosesAt'),
    ('driver_ask',schedule#>>'{driverOfferWindow,opensAt}'), ('driver_offer_close',schedule#>>'{driverOfferWindow,closesAt}')
 ) AS clocks(k,v) ORDER BY k LOOP
   IF c.due IS NULL OR cutoff IS NULL OR c.due>=cutoff THEN RAISE EXCEPTION 'invalid explicit clock'; END IF;
   SELECT * INTO prior FROM public.event_timer WHERE tenant_id=t AND occurrence_id=oid AND revision=rev AND clock_id=c.k;
   IF FOUND THEN
     IF (prior.source_outbox_id,prior.due_at,prior.expires_at) IS DISTINCT FROM (bid,c.due,cutoff)
       OR prior.state='superseded' THEN RAISE EXCEPTION 'timer replay conflict'; END IF;
     CONTINUE; -- Includes elapsed or already reserved work. Never replace it on replay.
   END IF;
   BEGIN
     INSERT INTO public.event_timer(tenant_id,occurrence_id,revision,clock_id,source_outbox_id,due_at,expires_at)
       SELECT t,oid,rev,c.k,bid,c.due,cutoff WHERE c.due>clock_timestamp();
     IF FOUND AND c.due<=clock_timestamp() THEN RAISE SQLSTATE 'PT001'; END IF;
   EXCEPTION WHEN SQLSTATE 'PT001' THEN NULL; -- Only the just-inserted, now overdue row rolls back.
   END;
 END LOOP;
END $$;

CREATE FUNCTION public.seats_event_timer_reserve(t uuid,bid uuid,oid uuid,rev integer,k text,due timestamptz,expiry timestamptz)
RETURNS text LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE schedule jsonb; job public.event_timer%ROWTYPE; observed timestamptz; projected timestamptz;
BEGIN
 schedule:=public.seats_event_timer_schedule(t,bid,oid,rev);
 projected:=(CASE k WHEN 'rider_ask' THEN schedule->>'requestOpensAt' WHEN 'ordinary_close' THEN schedule->>'confirmationClosesAt'
   WHEN 'publish' THEN schedule->>'publishAt' WHEN 'new_request_close' THEN schedule->>'requestClosesAt'
   WHEN 'driver_ask' THEN schedule#>>'{driverOfferWindow,opensAt}' WHEN 'driver_offer_close' THEN schedule#>>'{driverOfferWindow,closesAt}' END)::timestamptz;
 IF projected IS NULL OR projected IS DISTINCT FROM due OR (schedule->>'startsAt')::timestamptz IS DISTINCT FROM expiry
 THEN RAISE EXCEPTION 'timer source mismatch'; END IF;
 SELECT * INTO STRICT job FROM public.event_timer WHERE tenant_id=t AND occurrence_id=oid AND revision=rev AND clock_id=k FOR UPDATE;
 IF (job.source_outbox_id,job.due_at,job.expires_at) IS DISTINCT FROM (bid,due,expiry)
 THEN RAISE EXCEPTION 'stored timer mismatch'; END IF;
 IF job.state='reserved' THEN RETURN 'already_reserved'; END IF;
 observed:=clock_timestamp();
 IF job.state<>'pending' OR observed<due OR observed>=expiry THEN RAISE EXCEPTION 'timer outside reservation window'; END IF;
 UPDATE public.event_timer SET state='reserved',reserved_at=observed WHERE tenant_id=t AND occurrence_id=oid AND revision=rev AND clock_id=k AND state='pending';
 IF NOT FOUND OR clock_timestamp()>=expiry THEN RAISE EXCEPTION 'timer reservation expired or unavailable'; END IF;
 RETURN 'reserved';
END $$;

REVOKE ALL ON FUNCTION public.seats_event_timer_schedule(uuid,uuid,uuid,integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.seats_event_timer_reconcile(uuid,uuid,uuid,integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.seats_event_timer_reserve(uuid,uuid,uuid,integer,text,timestamptz,timestamptz) FROM PUBLIC;
