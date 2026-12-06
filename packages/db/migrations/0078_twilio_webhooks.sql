-- P4 (5 December 2026). Requires 0004 (contact_point, text_consent, consent_event), 0019 and
-- 0062 (message_intent, delivery_attempt and its text provider_sid).
--
-- The two fixed operations behind the signature-verified Twilio webhook routes
-- (apps/api/src/routes/sms/twilio-webhooks.ts). A webhook names a phone number or a message
-- SID, never a ward, and the API login (seats_app) has no privilege on delivery_attempt, so
-- both are SECURITY DEFINER functions that look across wards, like seats_people_claimable in
-- 0004. seats_app gains EXECUTE on these two functions and nothing else: no table, no new
-- column, no policy. The route verifies X-Twilio-Signature before calling either one.

-- An inbound text from p_phone. p_action is what the route's lexicon found: 'stop', 'start'
-- or 'none' (HELP and anything else: read only).
--   stop  : every person who has this number is stopped on it, with the same stored effect
--           as POST /v1/consent/stop (text_consent stopped by route 'stop', a 'stop' event).
--   start : a row stopped on this number goes back to 'given' only where that person had
--           consented on it before. START never creates consent and never lifts a dispute.
-- The Twilio message SID is kept in the event's detail; a repeated SID (Twilio retries a
-- webhook that timed out) writes nothing. Returns whether the number belongs to anyone,
-- whether texts to it are now off, and the one message language of its people (NULL when
-- unknown or mixed) so the reply can be in their language.
CREATE FUNCTION public.seats_twilio_reply_consent(p_phone text, p_action text, p_message_sid text)
RETURNS TABLE (known boolean, stopped boolean, language text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $reply$
DECLARE
  target record;
  at_time timestamptz := clock_timestamp();
  replay boolean;
  people integer := 0;
BEGIN
  IF p_phone IS NULL OR p_phone !~ '^\+[1-9][0-9]{6,14}$'
     OR p_action IS NULL OR p_action NOT IN ('stop', 'start', 'none')
     OR p_message_sid IS NULL OR p_message_sid !~ '^(SM|MM)[0-9a-f]{32}$' THEN
    RAISE EXCEPTION 'Invalid Twilio reply' USING ERRCODE = '22023';
  END IF;
  -- One reply per number at a time, so the repeated-SID check below cannot race itself.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('seats.twilio.reply:' || p_phone, 0));
  replay := EXISTS (SELECT FROM public.consent_event e
    WHERE e.phone = p_phone AND e.detail->>'message_sid' = p_message_sid);
  FOR target IN
    SELECT c.tenant_id, c.person_id FROM public.contact_point c
      WHERE c.kind = 'phone' AND c.value = p_phone AND c.state IN ('verified', 'unverified')
    UNION
    SELECT s.tenant_id, s.person_id FROM public.text_consent s WHERE s.phone = p_phone
  LOOP
    people := people + 1;
    IF replay THEN
      CONTINUE;
    END IF;
    IF p_action = 'stop' THEN
      INSERT INTO public.text_consent (tenant_id, person_id, phone, state, route, recorded_by, recorded_at)
        VALUES (target.tenant_id, target.person_id, p_phone, 'stopped', 'stop', target.person_id, at_time)
        ON CONFLICT (tenant_id, person_id, phone) DO UPDATE
          SET state = EXCLUDED.state, route = EXCLUDED.route,
              recorded_by = EXCLUDED.recorded_by, recorded_at = EXCLUDED.recorded_at;
      INSERT INTO public.consent_event (tenant_id, event_id, person_id, phone, kind, recorded_by, recorded_at, detail)
        VALUES (target.tenant_id, pg_catalog.gen_random_uuid(), target.person_id, p_phone, 'stop',
                target.person_id, at_time, pg_catalog.jsonb_build_object('message_sid', p_message_sid));
    ELSIF p_action = 'start' THEN
      UPDATE public.text_consent s
        SET state = 'given', route = 'reply-yes', recorded_by = target.person_id, recorded_at = at_time
        WHERE s.tenant_id = target.tenant_id AND s.person_id = target.person_id AND s.phone = p_phone
          AND s.state = 'stopped'
          AND EXISTS (SELECT FROM public.consent_event e
            WHERE e.tenant_id = s.tenant_id AND e.person_id = s.person_id AND e.phone = s.phone
              AND e.kind IN ('consent-web', 'consent-reply-yes', 'consent-verbal'));
      IF FOUND THEN
        INSERT INTO public.consent_event (tenant_id, event_id, person_id, phone, kind, recorded_by, recorded_at, detail)
          VALUES (target.tenant_id, pg_catalog.gen_random_uuid(), target.person_id, p_phone, 'consent-reply-yes',
                  target.person_id, at_time,
                  pg_catalog.jsonb_build_object('message_sid', p_message_sid, 'keyword', 'start'));
      END IF;
    END IF;
  END LOOP;
  known := people > 0;
  stopped := EXISTS (SELECT FROM public.text_consent s WHERE s.phone = p_phone AND s.state <> 'given');
  SELECT CASE WHEN count(DISTINCT p.message_language) = 1 THEN min(p.message_language) END INTO language
    FROM public.contact_point c
    JOIN public.people_profile p ON p.tenant_id = c.tenant_id AND p.person_id = c.person_id
    WHERE c.kind = 'phone' AND c.value = p_phone AND c.state IN ('verified', 'unverified');
  RETURN NEXT;
END
$reply$;
REVOKE ALL ON FUNCTION public.seats_twilio_reply_consent(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.seats_twilio_reply_consent(text, text, text) TO seats_app;

-- A Twilio status callback for one sent text, matched on the stored provider SID. Only a
-- final status moves the row, and only from 'provider_accepted': 'delivered', or
-- 'definite_failure' for failed/undelivered. A final row is never changed again, so a late
-- or repeated callback is harmless. A delivered attempt takes its intent with it, because
-- readers require the two states to agree (prior-publication-submission.ts). A failed attempt
-- deliberately leaves its intent at 'provider_accepted': the pair then disagrees and that reader
-- reports an unconfirmed submission, never a known one, and nothing is sent again. Returns whether
-- a row changed; an unknown SID or an in-flight status (queued, sent, ...) changes nothing.
CREATE FUNCTION public.seats_twilio_delivery_status(p_sid text, p_status text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $status$
DECLARE
  next_state text;
  hit record;
BEGIN
  IF p_sid IS NULL OR p_sid !~ '^(SM|MM)[0-9a-f]{32}$' OR p_status IS NULL THEN
    RAISE EXCEPTION 'Invalid Twilio status' USING ERRCODE = '22023';
  END IF;
  next_state := CASE p_status
    WHEN 'delivered' THEN 'delivered'
    WHEN 'undelivered' THEN 'definite_failure'
    WHEN 'failed' THEN 'definite_failure'
  END;
  IF next_state IS NULL THEN
    RETURN false;
  END IF;
  UPDATE public.delivery_attempt a SET state = next_state
    WHERE a.provider_sid = p_sid AND a.state = 'provider_accepted'
    RETURNING a.tenant_id, a.intent_id INTO hit;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  IF next_state = 'delivered' THEN
    UPDATE public.message_intent m SET state = 'delivered'
      WHERE m.tenant_id = hit.tenant_id AND m.intent_id = hit.intent_id AND m.state = 'provider_accepted';
  END IF;
  RETURN true;
END
$status$;
REVOKE ALL ON FUNCTION public.seats_twilio_delivery_status(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.seats_twilio_delivery_status(text, text) TO seats_app;
