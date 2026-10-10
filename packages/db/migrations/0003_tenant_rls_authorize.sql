-- WP-01 attempt 3 (review RV0135 F4, F9). 0001 and 0002 stay byte-identical.

-- F4: tenant-owned and person rows are under forced RLS for every non-owner role. With no ward
-- context the app role reads zero rows.
ALTER TABLE tenant ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_current ON tenant
  USING (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid);

ALTER TABLE membership ENABLE ROW LEVEL SECURITY;
ALTER TABLE membership FORCE ROW LEVEL SECURITY;
CREATE POLICY membership_isolation ON membership
  USING (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid);

-- A person row is visible only through a membership in the current ward.
ALTER TABLE person ENABLE ROW LEVEL SECURITY;
ALTER TABLE person FORCE ROW LEVEL SECURITY;
CREATE POLICY person_in_current_tenant ON person
  USING (EXISTS (
    SELECT 1 FROM membership m
    WHERE m.person_id = person.person_id
      AND m.tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid
  ));

-- The identity-to-person bridge is no longer readable by the app role at all.
REVOKE ALL ON person_auth_link FROM seats_app;

-- Authorization runs before any ward context exists, so it goes through one narrow function owned
-- by a non-login role. It answers only "which person and capabilities does this identity have in
-- this one ward", never a list.
DO $body$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'seats_authorizer') THEN
    CREATE ROLE seats_authorizer NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$body$;

GRANT USAGE ON SCHEMA public TO seats_authorizer;
GRANT SELECT ON person_auth_link, membership TO seats_authorizer;
CREATE POLICY membership_authorizer_lookup ON membership
  FOR SELECT TO seats_authorizer
  USING (true);

CREATE FUNCTION seats_authorize(p_auth_user uuid, p_tenant uuid)
RETURNS TABLE (person_id uuid, tenant_id uuid, capabilities text[])
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $body$
  SELECT l.person_id, m.tenant_id, m.capabilities
  FROM public.person_auth_link l
  JOIN public.membership m ON m.person_id = l.person_id AND m.tenant_id = p_tenant
  WHERE l.auth_user_id = p_auth_user AND l.revoked_at IS NULL
$body$;

ALTER FUNCTION seats_authorize(uuid, uuid) OWNER TO seats_authorizer;
REVOKE ALL ON FUNCTION seats_authorize(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION seats_authorize(uuid, uuid) TO seats_app;

-- F9 (INT2 ruling T2-004 item 2): a refused command keeps a receipt holding its refusal, so a retry
-- with the same command id replays it. A refusal commits no version.
ALTER TABLE command_receipt ALTER COLUMN committed_version DROP NOT NULL;

-- /ready compares applied migrations with the build (contract 04); the version list is not tenant data.
GRANT SELECT ON schema_migrations TO seats_app;
