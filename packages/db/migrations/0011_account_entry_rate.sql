-- Global-private opaque quotas. No raw contact, IP, session or tenant data.
DO $role$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='seats_entry_rate_authorizer') THEN
  CREATE ROLE seats_entry_rate_authorizer NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
 END IF;
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='seats_entry_rate_authorizer' AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole))
 OR EXISTS(SELECT 1 FROM pg_auth_members WHERE roleid=(SELECT oid FROM pg_roles WHERE rolname='seats_entry_rate_authorizer') OR member=(SELECT oid FROM pg_roles WHERE rolname='seats_entry_rate_authorizer')) THEN
  RAISE EXCEPTION 'Entry rate role unavailable';
 END IF;
END $role$;
GRANT USAGE ON SCHEMA public TO seats_entry_rate_authorizer;
-- UNNUMBERED, UNAPPLIED proposal. ROOT owns role/helper installation and audit exception.
-- Prerequisite: seats_entry_rate_authorizer is a dedicated NOLOGIN NOSUPERUSER NOBYPASSRLS
-- role with no app membership. Anonymous entry cannot require a ward/session tenant GUC.
-- This ONE global table stores opaque HMAC keys and bounded counters only. It is NOT a
-- tenant-table RLS weakening. ROOT must explicitly admit its global-table audit exception,
-- verify ownership/ACL/FORCE RLS under actual LOGIN roles, and schedule bounded expired-key
-- cleanup under separate authority. Secret rotation/config activation require coordinated
-- deployment; secret/window changes must not be used to clear active limits silently.
CREATE TABLE public.account_entry_rate_bucket (
  bucket_key text PRIMARY KEY CHECK (bucket_key ~ '^[0-9a-f]{64}$'),
  opened_at timestamptz NOT NULL,
  window_ms integer NOT NULL CHECK (window_ms > 0),
  spent integer NOT NULL CHECK (spent >= 0)
);
ALTER TABLE public.account_entry_rate_bucket OWNER TO seats_entry_rate_authorizer;
ALTER TABLE public.account_entry_rate_bucket ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.account_entry_rate_bucket FORCE ROW LEVEL SECURITY;
CREATE POLICY entry_rate_helper_only ON public.account_entry_rate_bucket
  FOR ALL TO seats_entry_rate_authorizer USING (true) WITH CHECK (true);
REVOKE ALL ON public.account_entry_rate_bucket FROM PUBLIC, seats_app, seats_worker;

CREATE FUNCTION public.seats_spend_entry_rate(p_keys text[], p_maxima integer[], p_windows_ms integer[])
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  i integer; k text; observed_at timestamptz; current_row public.account_entry_rate_bucket%ROWTYPE;
  allowed boolean := true; expired boolean;
BEGIN
  IF session_user <> 'seats_app' THEN RAISE EXCEPTION 'Entry rate unavailable' USING ERRCODE='42501'; END IF;
  IF cardinality(p_keys) NOT BETWEEN 1 AND 3 OR cardinality(p_maxima) IS DISTINCT FROM cardinality(p_keys)
    OR cardinality(p_windows_ms) IS DISTINCT FROM cardinality(p_keys)
    OR array_ndims(p_keys) IS DISTINCT FROM 1 OR array_lower(p_keys,1) IS DISTINCT FROM 1
    OR array_ndims(p_maxima) IS DISTINCT FROM 1 OR array_lower(p_maxima,1) IS DISTINCT FROM 1
    OR array_ndims(p_windows_ms) IS DISTINCT FROM 1 OR array_lower(p_windows_ms,1) IS DISTINCT FROM 1
    OR EXISTS (SELECT 1 FROM unnest(p_keys) AS key WHERE key IS NULL OR key !~ '^[0-9a-f]{64}$')
    OR (SELECT count(DISTINCT key) FROM unnest(p_keys) AS key) <> cardinality(p_keys)
    OR EXISTS (SELECT 1 FROM unnest(p_maxima) AS n WHERE n IS NULL OR n <= 0)
    OR EXISTS (SELECT 1 FROM unnest(p_windows_ms) AS n WHERE n IS NULL OR n <= 0)
  THEN RAISE EXCEPTION 'Entry rate configuration unavailable'; END IF;
  -- Deterministic order prevents two multi-bucket reservations locking in opposite order.
  -- ON CONFLICT may wait; acquire ALL row locks before reading wall clock or deciding expiry.
  FOR k IN SELECT key FROM unnest(p_keys) AS key ORDER BY key LOOP
    i := array_position(p_keys,k);
    INSERT INTO public.account_entry_rate_bucket(bucket_key,opened_at,window_ms,spent)
      VALUES(k,clock_timestamp(),p_windows_ms[i],0) ON CONFLICT(bucket_key) DO NOTHING;
    PERFORM 1 FROM public.account_entry_rate_bucket WHERE bucket_key=k FOR UPDATE;
  END LOOP;
  observed_at := clock_timestamp();
  FOR i IN 1..cardinality(p_keys) LOOP
    SELECT * INTO STRICT current_row FROM public.account_entry_rate_bucket WHERE bucket_key=p_keys[i];
    expired := current_row.opened_at + current_row.window_ms * interval '1 millisecond' <= observed_at;
    -- A live window configuration mismatch fails closed; it cannot reset an active bucket.
    IF NOT expired AND current_row.window_ms <> p_windows_ms[i] THEN
      RAISE EXCEPTION 'Entry rate configuration unavailable';
    END IF;
    IF NOT expired AND current_row.spent >= p_maxima[i] THEN allowed := false; END IF;
    UPDATE public.account_entry_rate_bucket SET
      opened_at=CASE WHEN expired THEN observed_at ELSE opened_at END,
      window_ms=CASE WHEN expired THEN p_windows_ms[i] ELSE window_ms END,
      spent=CASE WHEN expired THEN 1 WHEN spent < p_maxima[i] THEN spent+1 ELSE spent END
      WHERE bucket_key=p_keys[i];
  END LOOP;
  -- Denials must also COMMIT this isolated reservation; later entry failure must not roll it back.
  RETURN allowed;
END;
$$;
ALTER FUNCTION public.seats_spend_entry_rate(text[],integer[],integer[]) OWNER TO seats_entry_rate_authorizer;
REVOKE ALL ON FUNCTION public.seats_spend_entry_rate(text[],integer[],integer[]) FROM PUBLIC, seats_worker;
GRANT EXECUTE ON FUNCTION public.seats_spend_entry_rate(text[],integer[],integer[]) TO seats_app;
