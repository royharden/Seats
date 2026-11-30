-- Local one-off event reminders. A committed event command supplies the revision,
-- confirmation deadline and expiry. Missing a scheduling deadline never backfills a job.
CREATE TABLE public.local_event_reminder (
  tenant_id uuid NOT NULL, occurrence_id uuid NOT NULL, revision integer NOT NULL,
  source_outbox_id uuid NOT NULL, due_at timestamptz NOT NULL, expires_at timestamptz NOT NULL,
  scheduled_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- Only the local fixture owner can advance one event's clock.
  fixture_now timestamptz,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','completed','superseded','expired')),
  PRIMARY KEY (tenant_id, occurrence_id, revision),
  FOREIGN KEY (tenant_id, occurrence_id, revision) REFERENCES public.one_off_event_revision,
  FOREIGN KEY (tenant_id, source_outbox_id) REFERENCES public.domain_outbox,
  CHECK (scheduled_at < due_at AND due_at < expires_at)
);
CREATE TABLE public.local_event_reminder_recipient (
  tenant_id uuid NOT NULL, occurrence_id uuid NOT NULL, revision integer NOT NULL,
  witness_key_id text, witness_mac text CHECK (witness_mac ~ '^[a-f0-9]{64}$'),
  person_id uuid NOT NULL, notice_id uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','claimed','sent','suppressed','uncertain','failed')),
  PRIMARY KEY (tenant_id, occurrence_id, revision, person_id),
  FOREIGN KEY (tenant_id, occurrence_id, revision) REFERENCES public.local_event_reminder,
  FOREIGN KEY (tenant_id, person_id) REFERENCES public.people_profile
);
ALTER TABLE public.local_event_reminder ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.local_event_reminder FORCE ROW LEVEL SECURITY;
ALTER TABLE public.local_event_reminder_recipient ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.local_event_reminder_recipient FORCE ROW LEVEL SECURITY;
CREATE POLICY local_event_reminder_worker ON public.local_event_reminder TO seats_publication_worker USING (true) WITH CHECK (true);
CREATE POLICY local_event_reminder_recipient_worker ON public.local_event_reminder_recipient TO seats_publication_worker USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE(state) ON public.local_event_reminder, public.local_event_reminder_recipient TO seats_publication_worker;
GRANT UPDATE(witness_key_id,witness_mac) ON public.local_event_reminder_recipient TO seats_publication_worker;
GRANT SELECT ON public.one_off_event,public.one_off_event_revision,public.ride_request,public.request_leg,public.command_receipt TO seats_publication_worker;

CREATE FUNCTION public.seats_schedule_local_event_reminder() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE event_id uuid; edition integer; created timestamptz;
BEGIN
  IF NOT public.seats_local_mock_delivery_admitted() THEN RETURN NEW; END IF;
  event_id := (NEW.payload->>'occurrenceId')::uuid;
  edition := (NEW.payload->>'occurrenceRevision')::integer;
  IF NOT EXISTS (SELECT FROM public.command_receipt c
    WHERE c.tenant_id=NEW.tenant_id AND c.command_id=NEW.command_id AND c.committed_version=edition
      AND c.created_at=NEW.created_at AND c.actor_id::text=NEW.payload->>'actorId'
      AND c.result->>'family'='committed' AND c.result->>'kind'='one_off_event'
      AND c.result->>'occurrenceId'=event_id::text AND c.result->>'committedVersion'=edition::text
      AND c.result->>'inputVersion'=NEW.payload->>'inputVersion'
      AND (c.result->'tuple') IS NOT DISTINCT FROM (NEW.payload->'schedule'))
  THEN RETURN NEW; END IF;
  IF NOT EXISTS (SELECT FROM public.occurrence o JOIN public.one_off_event_revision h
      ON h.tenant_id=o.tenant_id AND h.occurrence_id=o.occurrence_id AND h.revision=o.revision
      WHERE o.tenant_id=NEW.tenant_id AND o.occurrence_id=event_id AND o.kind='one_off' AND o.revision=edition
        AND h.recorded_by::text=NEW.payload->>'actorId' AND h.recorded_at=NEW.created_at
        AND o.status=h.status AND h.status=CASE WHEN NEW.intent='calendar.event_cancel' THEN 'cancelled' ELSE 'scheduled' END)
  THEN RETURN NEW; END IF;
  UPDATE public.local_event_reminder SET state='superseded'
    WHERE tenant_id=NEW.tenant_id AND occurrence_id=event_id AND revision < edition AND state='pending';
  IF NEW.intent <> 'calendar.event_cancel' THEN
    created := clock_timestamp();
    INSERT INTO public.local_event_reminder(tenant_id,occurrence_id,revision,source_outbox_id,scheduled_at,due_at,expires_at)
    SELECT e.tenant_id,e.occurrence_id,h.revision,NEW.outbox_id,created,e.confirmation_closes_at,e.starts_at
    FROM public.one_off_event e JOIN public.one_off_event_revision h USING (tenant_id,occurrence_id)
    JOIN public.occurrence o USING (tenant_id,occurrence_id)
    WHERE e.tenant_id=NEW.tenant_id AND e.occurrence_id=event_id AND h.revision=edition AND o.revision=edition
      AND h.recorded_at=NEW.created_at AND h.recorded_by::text=NEW.payload->>'actorId'
      AND o.status='scheduled' AND h.status='scheduled' AND h.preview_digest=e.preview_digest AND h.draft=e.draft
      AND e.confirmation_closes_at=(NEW.payload#>>'{schedule,confirmationClosesAt}')::timestamptz
      AND e.starts_at=(NEW.payload#>>'{schedule,startsAt}')::timestamptz
      AND e.confirmation_closes_at>greatest(created,h.recorded_at) AND e.starts_at>e.confirmation_closes_at
    ON CONFLICT DO NOTHING;
  END IF;
  RETURN NEW;
END $$;
ALTER FUNCTION public.seats_schedule_local_event_reminder() OWNER TO seats_publication_worker;
REVOKE ALL ON FUNCTION public.seats_schedule_local_event_reminder() FROM PUBLIC;
CREATE CONSTRAINT TRIGGER local_event_reminder_from_command AFTER INSERT ON public.domain_outbox
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.intent IN ('calendar.event_create','calendar.event_revise','calendar.event_cancel') AND NEW.payload->>'kind'='one_off')
  EXECUTE FUNCTION public.seats_schedule_local_event_reminder();

-- Read a single bounded batch of due timers. The local publication worker role is
-- NOLOGIN and this entry point returns only the number of processed timers.
CREATE FUNCTION public.seats_tick_local_event_reminders() RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE job public.local_event_reminder%ROWTYPE; current_event public.occurrence%ROWTYPE; processed integer := 0; outcome text;
BEGIN
  IF session_user <> 'seats_worker' OR NOT public.seats_local_mock_delivery_admitted() THEN
    RAISE EXCEPTION 'Local worker required' USING ERRCODE='55000';
  END IF;
  FOR job IN SELECT * FROM public.local_event_reminder WHERE state='pending'
    AND due_at<=coalesce(fixture_now,clock_timestamp()) ORDER BY due_at,occurrence_id LIMIT 20 FOR UPDATE SKIP LOCKED LOOP
    PERFORM set_config('seats.tenant_id', job.tenant_id::text, true);
    SELECT * INTO current_event FROM public.occurrence WHERE tenant_id=job.tenant_id AND occurrence_id=job.occurrence_id;
    IF current_event.status IS DISTINCT FROM 'scheduled' OR current_event.revision IS DISTINCT FROM job.revision THEN outcome := 'superseded';
    ELSIF coalesce(job.fixture_now,clock_timestamp())>=job.expires_at THEN outcome := 'expired';
    ELSE
      INSERT INTO public.local_event_reminder_recipient(tenant_id,occurrence_id,revision,person_id)
        SELECT DISTINCT r.tenant_id,r.occurrence_id,r.occurrence_revision,r.requested_by FROM public.ride_request r
        JOIN public.request_leg l USING(tenant_id,request_id)
        WHERE r.tenant_id=job.tenant_id AND r.occurrence_id=job.occurrence_id AND r.occurrence_revision=job.revision
          AND l.intent='required' AND l.state IN ('awaiting_confirmation','confirmed','assigned','unmet','late_pending')
        ON CONFLICT DO NOTHING;
      outcome := 'completed';
    END IF;
    UPDATE public.local_event_reminder SET state=outcome WHERE tenant_id=job.tenant_id
      AND occurrence_id=job.occurrence_id AND revision=job.revision;
    processed := processed+1;
  END LOOP;
  RETURN processed;
END $$;
ALTER FUNCTION public.seats_tick_local_event_reminders() OWNER TO seats_publication_worker;
REVOKE ALL ON FUNCTION public.seats_tick_local_event_reminders() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.seats_tick_local_event_reminders() TO seats_worker;

-- Recheck the live occurrence, request, membership, stored language and consent at claim.
-- The caller commits this claim before I/O. A restart never resubmits a claimed notice.
CREATE FUNCTION public.seats_claim_local_event_reminders()
RETURNS TABLE (notice uuid, destination text, locale text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE item record; target record; observed timestamptz;
BEGIN
  IF session_user <> 'seats_worker' OR NOT public.seats_local_mock_delivery_admitted() THEN
    RAISE EXCEPTION 'Local worker required' USING ERRCODE='55000';
  END IF;
  FOR item IN SELECT n.*,t.fixture_now,t.expires_at FROM public.local_event_reminder_recipient n
    JOIN public.local_event_reminder t USING(tenant_id,occurrence_id,revision)
    WHERE n.state='pending' ORDER BY n.notice_id FOR UPDATE OF n SKIP LOCKED LOOP
    PERFORM set_config('seats.tenant_id', item.tenant_id::text, true);
    observed := coalesce(item.fixture_now,clock_timestamp());
    SELECT p.message_language AS language,c.value AS phone,e.timezone INTO target
      FROM public.occurrence o JOIN public.one_off_event e USING(tenant_id,occurrence_id)
      JOIN public.membership m ON m.tenant_id=o.tenant_id AND m.person_id=item.person_id
      JOIN public.people_profile p ON p.tenant_id=m.tenant_id AND p.person_id=m.person_id
      JOIN public.contact_point c ON c.tenant_id=p.tenant_id AND c.person_id=p.person_id
        AND c.kind='phone' AND c.sign_in AND c.state='verified'
      JOIN public.text_consent s ON s.tenant_id=c.tenant_id AND s.person_id=c.person_id AND s.phone=c.value
      WHERE o.tenant_id=item.tenant_id AND o.occurrence_id=item.occurrence_id AND o.revision=item.revision
        AND o.status='scheduled' AND o.kind='one_off' AND observed<item.expires_at
        AND p.account_state='claimed' AND 'member'=ANY(m.capabilities) AND s.state='given'
        AND NOT EXISTS (SELECT FROM public.contact_point other
          WHERE other.tenant_id=c.tenant_id AND other.person_id=c.person_id AND other.contact_id<>c.contact_id
            AND other.kind='phone' AND other.sign_in AND other.state='verified') AND p.message_language IN ('en','es','pt-BR')
        AND EXISTS (SELECT FROM public.ride_request r JOIN public.request_leg l USING(tenant_id,request_id)
          WHERE r.tenant_id=item.tenant_id AND r.occurrence_id=item.occurrence_id AND r.occurrence_revision=item.revision
            AND r.requested_by=item.person_id AND l.intent='required'
            AND l.state IN ('awaiting_confirmation','confirmed','assigned','unmet','late_pending'));
    IF NOT FOUND OR target.phone !~ '^\+1([2-9][0-9]{2}55501[0-9]{2}|555[0-9]{7})$' THEN
      UPDATE public.local_event_reminder_recipient SET state='suppressed' WHERE notice_id=item.notice_id;
    ELSIF (observed AT TIME ZONE target.timezone)::time >= time '07:30' AND (observed AT TIME ZONE target.timezone)::time < time '21:00' THEN
      UPDATE public.local_event_reminder_recipient SET state='claimed' WHERE notice_id=item.notice_id;
      notice:=item.notice_id; destination:=target.phone; locale:=target.language; RETURN NEXT; RETURN;
    END IF;
  END LOOP;
END $$;
ALTER FUNCTION public.seats_claim_local_event_reminders() OWNER TO seats_publication_worker;
REVOKE ALL ON FUNCTION public.seats_claim_local_event_reminders() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.seats_claim_local_event_reminders() TO seats_worker;

CREATE FUNCTION public.seats_witness_local_event_reminder(id uuid, key_id text, mac text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF session_user <> 'seats_worker' OR NOT public.seats_local_mock_delivery_admitted() OR
      key_id IS DISTINCT FROM 'local-fixture-v1' OR mac IS NULL OR mac !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'Invalid local reminder witness' USING ERRCODE='55000';
  END IF;
  UPDATE public.local_event_reminder_recipient SET witness_key_id=key_id,witness_mac=mac
    WHERE notice_id=id AND state='claimed' AND witness_mac IS NULL;
  RETURN FOUND;
END $$;
ALTER FUNCTION public.seats_witness_local_event_reminder(uuid,text,text) OWNER TO seats_publication_worker;
REVOKE ALL ON FUNCTION public.seats_witness_local_event_reminder(uuid,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.seats_witness_local_event_reminder(uuid,text,text) TO seats_worker;

CREATE FUNCTION public.seats_finish_local_event_reminder(id uuid, outcome text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF session_user <> 'seats_worker' OR NOT public.seats_local_mock_delivery_admitted() OR outcome NOT IN ('sent','uncertain','failed') THEN
    RAISE EXCEPTION 'Invalid local reminder outcome' USING ERRCODE='55000';
  END IF;
  UPDATE public.local_event_reminder_recipient SET state=outcome WHERE notice_id=id AND state='claimed';
  RETURN FOUND;
END $$;
ALTER FUNCTION public.seats_finish_local_event_reminder(uuid,text) OWNER TO seats_publication_worker;
REVOKE ALL ON FUNCTION public.seats_finish_local_event_reminder(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.seats_finish_local_event_reminder(uuid,text) TO seats_worker;
