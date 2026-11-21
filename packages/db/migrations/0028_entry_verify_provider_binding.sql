-- Additive external Verify attempt journal. No phone, OTP, key or session copy.
-- Apply only in a separately authorized per-file migration operation.
CREATE TABLE public.entry_verify_provider_binding (
  challenge_id uuid PRIMARY KEY REFERENCES public.account_entry_challenge(challenge_id) ON DELETE RESTRICT,
  binding_sha256 text NOT NULL CHECK (binding_sha256 ~ '^[0-9a-f]{64}$'),
  account_sid text NOT NULL CHECK (account_sid ~ '^AC[0-9a-f]{32}$'),
  service_sid text NOT NULL CHECK (service_sid ~ '^VA[0-9a-f]{32}$'),
  verification_sid text CHECK (verification_sid ~ '^VE[0-9a-f]{32}$'),
  expires_at timestamptz NOT NULL CHECK (isfinite(expires_at)),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp() CHECK (isfinite(created_at) AND created_at<expires_at),
  delivery_claim_id uuid NOT NULL,
  delivery_state text NOT NULL CHECK (delivery_state IN ('pending','sent','failed','uncertain')),
  check_state text NOT NULL CHECK (check_state IN ('idle','pending','approved','uncertain')),
  last_check_claim_id uuid,
  UNIQUE(service_sid,verification_sid),
  CHECK ((delivery_state='sent')=(verification_sid IS NOT NULL)),
  CHECK (delivery_state='sent' OR check_state='idle' AND last_check_claim_id IS NULL),
  CHECK (check_state='idle' OR last_check_claim_id IS NOT NULL)
);

CREATE FUNCTION public.entry_verify_provider_binding_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $body$
DECLARE c record;
BEGIN
  -- Caller must hold the canonical entry mutex before this row is acquired.
  -- The adapter derives the digest from the actual immutable canonical binding;
  -- the digest is restrictive DATA, never caller permission or an OTP proof.
  SELECT state,claim_id,claim_until,expires_at INTO c FROM public.account_entry_challenge
    WHERE challenge_id=NEW.challenge_id;
  IF NOT FOUND OR c.expires_at IS DISTINCT FROM NEW.expires_at
    OR c.expires_at<=clock_timestamp() OR c.claim_until IS NULL OR c.claim_until<=clock_timestamp() THEN
    RAISE EXCEPTION 'current entry provider binding unavailable' USING ERRCODE='23514';
  END IF;
  IF TG_OP='INSERT' THEN
    IF c.state<>'delivery-claimed' OR c.claim_id IS DISTINCT FROM NEW.delivery_claim_id
      OR NEW.delivery_state<>'pending' OR NEW.check_state<>'idle'
      OR NEW.verification_sid IS NOT NULL OR NEW.last_check_claim_id IS NOT NULL THEN
      RAISE EXCEPTION 'entry provider reservation unavailable' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END IF;
  IF ROW(NEW.challenge_id,NEW.binding_sha256,NEW.account_sid,NEW.service_sid,NEW.expires_at,NEW.created_at,NEW.delivery_claim_id)
    IS DISTINCT FROM ROW(OLD.challenge_id,OLD.binding_sha256,OLD.account_sid,OLD.service_sid,OLD.expires_at,OLD.created_at,OLD.delivery_claim_id) THEN
    RAISE EXCEPTION 'entry provider identity immutable' USING ERRCODE='23514';
  END IF;
  IF NEW IS NOT DISTINCT FROM OLD THEN RETURN NEW; END IF;
  IF OLD.delivery_state='pending' THEN
    IF c.state='delivery-claimed' AND c.claim_id=OLD.delivery_claim_id
      AND NEW.delivery_state IN ('sent','failed','uncertain') AND NEW.check_state='idle'
      AND NEW.last_check_claim_id IS NULL THEN RETURN NEW; END IF;
  ELSIF OLD.delivery_state='sent' AND NEW.delivery_state='sent'
    AND NEW.verification_sid IS NOT DISTINCT FROM OLD.verification_sid THEN
    IF c.state='verification-claimed' AND c.claim_id=NEW.last_check_claim_id THEN
      IF OLD.check_state='idle' AND NEW.check_state='pending'
        AND NEW.last_check_claim_id IS DISTINCT FROM OLD.last_check_claim_id THEN RETURN NEW; END IF;
      IF OLD.check_state='pending' AND NEW.check_state IN ('idle','approved','uncertain')
        AND NEW.last_check_claim_id=OLD.last_check_claim_id THEN RETURN NEW; END IF;
    END IF;
  END IF;
  RAISE EXCEPTION 'entry provider attempt sealed' USING ERRCODE='23514';
END;
$body$;
REVOKE ALL ON FUNCTION public.entry_verify_provider_binding_guard() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.entry_verify_provider_binding_guard() TO seats_app;
CREATE TRIGGER entry_verify_provider_binding_transition BEFORE INSERT OR UPDATE ON public.entry_verify_provider_binding
  FOR EACH ROW EXECUTE FUNCTION public.entry_verify_provider_binding_guard();
ALTER TABLE public.entry_verify_provider_binding ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.entry_verify_provider_binding FORCE ROW LEVEL SECURITY;
CREATE POLICY entry_verify_provider_app ON public.entry_verify_provider_binding TO seats_app
  USING (session_user='seats_app') WITH CHECK (session_user='seats_app');
REVOKE ALL ON public.entry_verify_provider_binding FROM PUBLIC,seats_worker,seats_app;
GRANT SELECT,INSERT,UPDATE ON public.entry_verify_provider_binding TO seats_app;
-- No deletion/retention policy or automatic cleanup is invented here. Before any
-- challenge deletion/restore workflow, reconcile this restrictive association
-- and unresolved provider attempts with the separately authorized recovery work.
