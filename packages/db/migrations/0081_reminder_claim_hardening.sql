-- R2 pilot hardening (10 December 2026). Requires 0072, 0077, 0079 and 0080 (event reminders).
--
-- B1. Consent was read only at claim, so a STOP that arrived after the claim and before the
--     send still got that one reminder. The witness step (the last database step before the
--     provider call) now re-reads consent for the exact phone the claim returned and blocks
--     the reminder when it is no longer given. Nothing else is rechecked there: an event
--     cancelled after the claim still sends its one reminder (owner decision B1).
-- B2. A worker that died left its row 'claimed' for ever. A claim now carries a time and a
--     count, and a stale claim is recovered after a bounded lease without a second send.
--
-- Nothing here sends or permits a send.

-- Both columns are written only by the SECURITY DEFINER functions below, which run as their
-- owner seats_publication_worker. The login role seats_worker gets no column grant.
ALTER TABLE public.local_event_reminder_recipient
  ADD COLUMN claimed_at timestamptz,
  ADD COLUMN claim_count smallint NOT NULL DEFAULT 0 CHECK (claim_count >= 0);
GRANT UPDATE(claimed_at, claim_count) ON public.local_event_reminder_recipient TO seats_publication_worker;

-- Same checks as 0079, in place (signature, owner and grants are kept by OR REPLACE). The only
-- change is that a claim records when it was taken, on the same observed clock the checks use,
-- and how many times this row has been claimed.
CREATE OR REPLACE FUNCTION public.seats_claim_local_event_reminders(p_real_destinations boolean)
RETURNS TABLE (notice uuid, destination text, locale text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE item record; target record; observed timestamptz;
BEGIN
  IF session_user <> 'seats_worker' OR NOT public.seats_local_mock_delivery_admitted() OR p_real_destinations IS NULL THEN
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
    IF NOT FOUND OR NOT (target.phone ~ '^\+1([2-9][0-9]{2}55501[0-9]{2}|555[0-9]{7})$'
        OR (p_real_destinations AND target.phone ~ '^\+1[2-9][0-9]{2}[2-9][0-9]{6}$')) THEN
      UPDATE public.local_event_reminder_recipient SET state='suppressed' WHERE notice_id=item.notice_id;
    ELSIF (observed AT TIME ZONE target.timezone)::time >= time '07:30' AND (observed AT TIME ZONE target.timezone)::time < time '21:00' THEN
      UPDATE public.local_event_reminder_recipient SET state='claimed',claimed_at=observed,claim_count=claim_count+1
        WHERE notice_id=item.notice_id;
      notice:=item.notice_id; destination:=target.phone; locale:=target.language; RETURN NEXT; RETURN;
    END IF;
  END LOOP;
END $$;

-- B1. The witness is stored before the provider call and is single-winner (state 'claimed' and
-- no witness yet, under the row lock), so it is the place to re-read consent. The three-argument
-- version is dropped, not overloaded, so the worker has exactly one callable path. Returns
--   'stored'   witness kept; the caller may submit.
--   'stopped'  consent for that phone is no longer given: the row is 'suppressed', no witness is
--              kept and the caller must not submit.
--   'stale'    the row is no longer this caller's to send (recovered, or already witnessed).
-- Only consent for (person, that phone) is re-read. Event status, legs and membership are not,
-- so a reminder claimed before a cancellation still sends. A STOP that commits after this
-- function returns and before the provider call is not seen here.
DROP FUNCTION public.seats_witness_local_event_reminder(uuid, text, text);
CREATE FUNCTION public.seats_witness_local_event_reminder(id uuid, key_id text, mac text, p_destination text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE item record;
BEGIN
  IF session_user <> 'seats_worker' OR NOT public.seats_local_mock_delivery_admitted() OR key_id IS NULL
      OR (key_id <> 'local-fixture-v1'
          AND key_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$')
      OR mac IS NULL OR mac !~ '^[a-f0-9]{64}$' OR p_destination IS NULL THEN
    RAISE EXCEPTION 'Invalid local reminder witness' USING ERRCODE='55000';
  END IF;
  SELECT n.tenant_id,n.person_id INTO item FROM public.local_event_reminder_recipient n
    WHERE n.notice_id=id AND n.state='claimed' AND n.witness_mac IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN 'stale'; END IF;
  PERFORM set_config('seats.tenant_id', item.tenant_id::text, true);
  IF NOT EXISTS (SELECT FROM public.text_consent s WHERE s.tenant_id=item.tenant_id
      AND s.person_id=item.person_id AND s.phone=p_destination AND s.state='given') THEN
    UPDATE public.local_event_reminder_recipient SET state='suppressed' WHERE notice_id=id;
    RETURN 'stopped';
  END IF;
  UPDATE public.local_event_reminder_recipient SET witness_key_id=key_id,witness_mac=mac WHERE notice_id=id;
  RETURN 'stored';
END $$;
ALTER FUNCTION public.seats_witness_local_event_reminder(uuid,text,text,text) OWNER TO seats_publication_worker;
REVOKE ALL ON FUNCTION public.seats_witness_local_event_reminder(uuid,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.seats_witness_local_event_reminder(uuid,text,text,text) TO seats_worker;

-- B2. Recover claims whose worker stopped. The lease is ten minutes on the same observed clock
-- the claim used (the event's fixture clock when set, else the database clock), so a claim and
-- its age are always measured on one clock. For each 'claimed' row:
--   no claim time (claimed before this migration): the lease starts now; nothing else changes.
--   inside the lease: untouched.
--   past the lease, witness stored: the provider call may have happened. The row becomes
--     'uncertain' and is never submitted again.
--   past the lease, no witness, claimed at most once: back to 'pending', so the ordinary claim
--     re-runs every check (expiry, quiet hours, consent, membership). This happens once.
--   past the lease, no witness, claimed twice: 'failed'. No loop.
-- A slow worker that is still alive cannot cause a second send, because the witness is
-- single-winner. While its row is back in 'pending' its witness call returns 'stale'. If another
-- worker has claimed the row again, whichever of the two calls the witness first stores it and
-- sends (that may be the old holder); the other gets 'stale'. One send either way, and consent
-- is re-read by the winner.
-- Returns one row of counts so the worker can log them. No identifiers leave this function.
CREATE FUNCTION public.seats_recover_stale_local_event_reminders()
RETURNS TABLE (requeued integer, uncertain integer, abandoned integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE item record; observed timestamptz;
BEGIN
  IF session_user <> 'seats_worker' OR NOT public.seats_local_mock_delivery_admitted() THEN
    RAISE EXCEPTION 'Local worker required' USING ERRCODE='55000';
  END IF;
  requeued := 0; uncertain := 0; abandoned := 0;
  FOR item IN SELECT n.notice_id,n.witness_mac,n.claimed_at,n.claim_count,t.fixture_now
    FROM public.local_event_reminder_recipient n
    JOIN public.local_event_reminder t USING(tenant_id,occurrence_id,revision)
    WHERE n.state='claimed' ORDER BY n.notice_id FOR UPDATE OF n SKIP LOCKED LOOP
    observed := coalesce(item.fixture_now,clock_timestamp());
    IF item.claimed_at IS NULL THEN
      UPDATE public.local_event_reminder_recipient SET claimed_at=observed WHERE notice_id=item.notice_id;
    ELSIF observed-item.claimed_at >= interval '10 minutes' THEN
      IF item.witness_mac IS NOT NULL THEN
        UPDATE public.local_event_reminder_recipient SET state='uncertain' WHERE notice_id=item.notice_id;
        uncertain := uncertain+1;
      ELSIF item.claim_count <= 1 THEN
        UPDATE public.local_event_reminder_recipient SET state='pending',claimed_at=NULL,claim_count=1
          WHERE notice_id=item.notice_id;
        requeued := requeued+1;
      ELSE
        UPDATE public.local_event_reminder_recipient SET state='failed' WHERE notice_id=item.notice_id;
        abandoned := abandoned+1;
      END IF;
    END IF;
  END LOOP;
  RETURN NEXT;
END $$;
ALTER FUNCTION public.seats_recover_stale_local_event_reminders() OWNER TO seats_publication_worker;
REVOKE ALL ON FUNCTION public.seats_recover_stale_local_event_reminders() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.seats_recover_stale_local_event_reminders() TO seats_worker;
