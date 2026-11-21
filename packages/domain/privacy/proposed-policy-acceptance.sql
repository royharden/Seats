-- Proposed only. INT owns migration, trusted selector provisioning, RLS policies and grants.
-- Selector references an existing approved record. It contains no approval text or seed.
CREATE TABLE public.privacy_active_policy (
  tenant_id uuid PRIMARY KEY,
  policy_digest text NOT NULL,
  FOREIGN KEY (tenant_id,policy_digest) REFERENCES public.dispatch_policy_acceptance
);
CREATE FUNCTION public.privacy_lock_policy_selection() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(190775,10);
  RETURN NULL;
END;
$$;
CREATE TRIGGER serialize_policy_selection BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE
ON public.privacy_active_policy FOR EACH STATEMENT EXECUTE FUNCTION public.privacy_lock_policy_selection();
CREATE TABLE public.privacy_policy_receipt (
  tenant_id uuid NOT NULL,
  policy_digest text NOT NULL,
  person_id uuid NOT NULL,
  authority_id uuid NOT NULL,
  accepted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id,policy_digest),
  FOREIGN KEY (tenant_id,policy_digest) REFERENCES public.dispatch_policy_acceptance
);
ALTER TABLE public.privacy_active_policy ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.privacy_active_policy FORCE ROW LEVEL SECURITY;
ALTER TABLE public.privacy_policy_receipt ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.privacy_policy_receipt FORCE ROW LEVEL SECURITY;
-- Integration requires immutable approved content, active tenant/actor RLS, append-only
-- receipt privileges, and the canonical authority/ward writer fences. No grants here.
