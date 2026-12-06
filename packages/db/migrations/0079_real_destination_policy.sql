-- P8 (5 December 2026). Requires 0072 (local event reminders).
--
-- The reminder claim in 0072 suppressed every destination except fictional 555 numbers. The
-- worker now passes the destination policy it was configured with: p_real_destinations is true
-- only when the worker sends through a real provider (SMS_PROVIDER=twilio) AND the real-phone
-- policy is on (OTP_PROVIDER=twilio-verify, realPhonesAllowed in @seats/shared). Then a
-- real-format US number (+1NXXNXXXXXX) may also be claimed. The default stays 555-only, and
-- every other check (live event, request, membership, verified single phone, consent, language,
-- quiet hours) is unchanged from 0072.
CREATE FUNCTION public.seats_claim_local_event_reminders(p_real_destinations boolean)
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
      UPDATE public.local_event_reminder_recipient SET state='claimed' WHERE notice_id=item.notice_id;
      notice:=item.notice_id; destination:=target.phone; locale:=target.language; RETURN NEXT; RETURN;
    END IF;
  END LOOP;
END $$;
ALTER FUNCTION public.seats_claim_local_event_reminders(boolean) OWNER TO seats_publication_worker;
REVOKE ALL ON FUNCTION public.seats_claim_local_event_reminders(boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.seats_claim_local_event_reminders(boolean) TO seats_worker;

-- The 0072 no-argument claim keeps its name and grants and becomes the 555-only default.
CREATE OR REPLACE FUNCTION public.seats_claim_local_event_reminders()
RETURNS TABLE (notice uuid, destination text, locale text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  RETURN QUERY SELECT c.notice,c.destination,c.locale FROM public.seats_claim_local_event_reminders(false) c;
END $$;
