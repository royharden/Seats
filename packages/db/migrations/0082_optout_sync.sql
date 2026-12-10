-- R1 (10 December 2026). Requires 0004 (contact_point, text_consent, consent_event), 0062/0077
-- (delivery_attempt witness and provider SID), 0078 and 0080 (Twilio reply and status functions).
--
-- Opt-out sync for a local app with no public webhook address. Twilio's Advanced Opt-Out blocks a
-- stopped number inside Twilio; these are the stored operations the worker (seats_worker) uses to
-- learn about it from Twilio's own records instead of from a webhook:
--   1. a send Twilio refused as opted out (error 21610) records the STOP;
--   2. a catch-up reader passes Twilio's list of incoming texts through 0078's reply function;
--   3. texts still awaiting a final delivery status are re-read and passed to 0080's status function.
-- Nothing here sends or permits a send. No table privilege is granted to any login role.

-- 1. Twilio refused a text to p_phone because that number has opted out. There is no incoming
-- message id, so 0078's reply function (which requires one) cannot be used. The stored effect is
-- the same as its 'stop' branch: text_consent stopped by route 'stop' and one 'stop' event per
-- person who has the number. A person already stopped on the number is left alone, so a repeated
-- refusal writes nothing. Returns whether anything was written.
CREATE FUNCTION public.seats_twilio_refusal_stop(p_phone text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $refusal$
DECLARE
  target record;
  at_time timestamptz := clock_timestamp();
  wrote boolean := false;
BEGIN
  IF p_phone IS NULL OR p_phone !~ '^\+[1-9][0-9]{6,14}$' THEN
    RAISE EXCEPTION 'Invalid Twilio refusal' USING ERRCODE = '22023';
  END IF;
  -- The same lock as the reply function, so a refusal and a reply for one number never interleave.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('seats.twilio.reply:' || p_phone, 0));
  FOR target IN
    SELECT c.tenant_id, c.person_id FROM public.contact_point c
      WHERE c.kind = 'phone' AND c.value = p_phone AND c.state IN ('verified', 'unverified')
    UNION
    SELECT s.tenant_id, s.person_id FROM public.text_consent s WHERE s.phone = p_phone
  LOOP
    IF EXISTS (SELECT FROM public.text_consent s
        WHERE s.tenant_id = target.tenant_id AND s.person_id = target.person_id
          AND s.phone = p_phone AND s.state = 'stopped') THEN
      CONTINUE;
    END IF;
    INSERT INTO public.text_consent (tenant_id, person_id, phone, state, route, recorded_by, recorded_at)
      VALUES (target.tenant_id, target.person_id, p_phone, 'stopped', 'stop', target.person_id, at_time)
      ON CONFLICT (tenant_id, person_id, phone) DO UPDATE
        SET state = EXCLUDED.state, route = EXCLUDED.route,
            recorded_by = EXCLUDED.recorded_by, recorded_at = EXCLUDED.recorded_at;
    INSERT INTO public.consent_event (tenant_id, event_id, person_id, phone, kind, recorded_by, recorded_at, detail)
      VALUES (target.tenant_id, pg_catalog.gen_random_uuid(), target.person_id, p_phone, 'stop',
              target.person_id, at_time, pg_catalog.jsonb_build_object('source', 'twilio-21610'));
    wrote := true;
  END LOOP;
  RETURN wrote;
END
$refusal$;
REVOKE ALL ON FUNCTION public.seats_twilio_refusal_stop(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.seats_twilio_refusal_stop(text) TO seats_worker;

-- 2. The catch-up reader runs in the worker. It calls the two 0078/0080 functions unchanged; the
-- API login keeps its own grant for the webhook routes.
GRANT EXECUTE ON FUNCTION public.seats_twilio_reply_consent(text, text, text) TO seats_worker;
GRANT EXECUTE ON FUNCTION public.seats_twilio_delivery_status(text, text) TO seats_worker;

-- How far the reader has read: the newest sent time Twilio listed in a complete pass (Twilio's
-- clock, never this machine's). One row for the whole
-- installation (Twilio's list is per account, not per ward). No role has any privilege on the
-- table; the two functions below are the only way in.
CREATE TABLE public.twilio_inbound_cursor (
  only_row boolean PRIMARY KEY DEFAULT true CHECK (only_row),
  seen_through timestamptz NOT NULL
);
ALTER TABLE public.twilio_inbound_cursor ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.twilio_inbound_cursor FROM PUBLIC;

-- NULL until the first complete pass.
CREATE FUNCTION public.seats_twilio_inbound_seen()
RETURNS timestamptz
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $seen$
  SELECT c.seen_through FROM public.twilio_inbound_cursor c;
$seen$;
REVOKE ALL ON FUNCTION public.seats_twilio_inbound_seen() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.seats_twilio_inbound_seen() TO seats_worker;

-- Forward only: an older time never replaces a newer one.
CREATE FUNCTION public.seats_twilio_inbound_advance(p_seen timestamptz)
RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $advance$
DECLARE
  result timestamptz;
BEGIN
  IF p_seen IS NULL OR p_seen > clock_timestamp() + interval '1 hour' THEN
    RAISE EXCEPTION 'Invalid Twilio cursor' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.twilio_inbound_cursor (only_row, seen_through) VALUES (true, p_seen)
    ON CONFLICT (only_row) DO UPDATE
      SET seen_through = greatest(public.twilio_inbound_cursor.seen_through, EXCLUDED.seen_through)
    RETURNING seen_through INTO result;
  RETURN result;
END
$advance$;
REVOKE ALL ON FUNCTION public.seats_twilio_inbound_advance(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.seats_twilio_inbound_advance(timestamptz) TO seats_worker;

-- 3. Texts a real provider accepted that have no final status yet, with what the adapter's
-- fetchKnown needs to re-read one: the provider SID, the local reference and the stored witness.
-- Notices are delivery_attempt rows at 'provider_accepted'; reminders are recipient rows at 'sent'
-- with a SID. Returns no phone number and no message text. The order is random so a text that
-- never reaches a final status cannot keep newer ones out of the bounded batch. A reminder stops
-- being asked about three days after its event. Known limit: delivery_attempt stores no time, so
-- a notice Twilio never gives a final status for (deleted or redacted there, or sent under an
-- earlier witness key) stays in the pool and is asked about again from time to time.
CREATE FUNCTION public.seats_twilio_accepted_texts(p_limit integer)
RETURNS TABLE (sid text, client_ref text, witness jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $accepted$
  SELECT t.sid, t.client_ref, t.witness FROM (
    SELECT a.provider_sid AS sid, a.client_ref::text AS client_ref, a.request_witness AS witness
      FROM public.delivery_attempt a
      WHERE a.state = 'provider_accepted' AND a.provider_sid ~ '^(SM|MM)[0-9a-f]{32}$'
        AND a.client_ref IS NOT NULL AND a.request_witness IS NOT NULL
    UNION ALL
    SELECT r.provider_sid, r.notice_id::text,
           pg_catalog.jsonb_build_object('version', 'v1', 'keyId', r.witness_key_id, 'mac', r.witness_mac)
      FROM public.local_event_reminder_recipient r
      JOIN public.local_event_reminder t USING (tenant_id, occurrence_id, revision)
      WHERE r.state = 'sent' AND r.provider_sid IS NOT NULL
        AND r.witness_key_id IS NOT NULL AND r.witness_mac IS NOT NULL
        AND t.expires_at > pg_catalog.clock_timestamp() - interval '3 days'
  ) t
  ORDER BY pg_catalog.random()
  LIMIT least(greatest(coalesce(p_limit, 0), 0), 200);
$accepted$;
REVOKE ALL ON FUNCTION public.seats_twilio_accepted_texts(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.seats_twilio_accepted_texts(integer) TO seats_worker;
