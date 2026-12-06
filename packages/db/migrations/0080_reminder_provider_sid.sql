-- P11 (5 December 2026). Requires 0072 (event reminders), 0077 and 0078 (Twilio status callback).
--
-- An event reminder sent through a real provider keeps the provider's message SID, so the P4
-- status callback can find it and record what happened to the text, as it already does for
-- notices. Nothing here sends or permits a send; the sink path stores no SID and is unchanged.
--
-- Reminder recipient states, oldest meaning first:
--   'sent'             the provider accepted the text (sink receipt, or a Twilio receipt that is
--                      not already failed). Only a 'sent' row with a SID can move further.
--   'delivered'        final: Twilio reported delivered.
--   'definite_failure' final: Twilio reported undelivered or failed.
-- 'uncertain' (no receipt) and 'failed' have no SID, so no callback can match them.

ALTER TABLE public.local_event_reminder_recipient
  ADD COLUMN provider_sid text CHECK (provider_sid ~ '^(SM|MM)[0-9a-f]{32}$') UNIQUE,
  ADD CONSTRAINT local_event_reminder_recipient_sid_only_when_sent
    CHECK (provider_sid IS NULL OR state IN ('sent', 'delivered', 'definite_failure'));
ALTER TABLE public.local_event_reminder_recipient DROP CONSTRAINT local_event_reminder_recipient_state_check;
ALTER TABLE public.local_event_reminder_recipient ADD CONSTRAINT local_event_reminder_recipient_state_check
  CHECK (state IN ('pending','claimed','sent','suppressed','uncertain','failed','delivered','definite_failure'));
GRANT UPDATE(provider_sid) ON public.local_event_reminder_recipient TO seats_publication_worker;

-- The worker's one finish entry point gains the SID. The two-argument version is dropped, not
-- overloaded, so the worker has exactly one callable path. A SID is accepted only with 'sent'.
DROP FUNCTION public.seats_finish_local_event_reminder(uuid, text);
CREATE FUNCTION public.seats_finish_local_event_reminder(id uuid, outcome text, p_sid text DEFAULT NULL) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF session_user <> 'seats_worker' OR NOT public.seats_local_mock_delivery_admitted() OR outcome NOT IN ('sent','uncertain','failed')
      OR (p_sid IS NOT NULL AND (outcome <> 'sent' OR p_sid !~ '^(SM|MM)[0-9a-f]{32}$')) THEN
    RAISE EXCEPTION 'Invalid local reminder outcome' USING ERRCODE='55000';
  END IF;
  UPDATE public.local_event_reminder_recipient SET state=outcome, provider_sid=p_sid WHERE notice_id=id AND state='claimed';
  RETURN FOUND;
END $$;
ALTER FUNCTION public.seats_finish_local_event_reminder(uuid,text,text) OWNER TO seats_publication_worker;
REVOKE ALL ON FUNCTION public.seats_finish_local_event_reminder(uuid,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.seats_finish_local_event_reminder(uuid,text,text) TO seats_worker;

-- 0078's status callback, unchanged for notices, then the same rule for a reminder: only a final
-- status moves a row, only from 'sent', and a final row is never changed again. Returns whether a
-- row changed.
CREATE OR REPLACE FUNCTION public.seats_twilio_delivery_status(p_sid text, p_status text)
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
  IF FOUND THEN
    IF next_state = 'delivered' THEN
      UPDATE public.message_intent m SET state = 'delivered'
        WHERE m.tenant_id = hit.tenant_id AND m.intent_id = hit.intent_id AND m.state = 'provider_accepted';
    END IF;
    RETURN true;
  END IF;
  UPDATE public.local_event_reminder_recipient r SET state = next_state
    WHERE r.provider_sid = p_sid AND r.state = 'sent';
  RETURN FOUND;
END
$status$;
REVOKE ALL ON FUNCTION public.seats_twilio_delivery_status(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.seats_twilio_delivery_status(text, text) TO seats_app;
