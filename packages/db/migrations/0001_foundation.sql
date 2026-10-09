-- WP-01 foundation. Migrations are the schema authority.
-- seats_app is created here without a password. The local provisioner sets
-- the fixture password from the assigned environment after this file applies.

CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TABLE schema_migrations (
  version text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

DO $body$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'seats_app') THEN
    CREATE ROLE seats_app LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$body$;

CREATE TABLE person (
  person_id uuid PRIMARY KEY,
  display_name text NOT NULL,
  created_at timestamptz NOT NULL
);

CREATE TABLE tenant (
  tenant_id uuid PRIMARY KEY,
  name text NOT NULL,
  timezone text NOT NULL,
  CONSTRAINT tenant_timezone_iana CHECK (timezone <> '')
);

CREATE TABLE membership (
  tenant_id uuid NOT NULL REFERENCES tenant (tenant_id),
  person_id uuid NOT NULL REFERENCES person (person_id),
  capabilities text[] NOT NULL,
  PRIMARY KEY (tenant_id, person_id)
);

CREATE TABLE tenant_stream (
  tenant_id uuid PRIMARY KEY REFERENCES tenant (tenant_id),
  version integer NOT NULL CHECK (version >= 0)
);

CREATE TABLE tenant_marker (
  tenant_id uuid NOT NULL REFERENCES tenant (tenant_id),
  marker_id uuid NOT NULL,
  label text NOT NULL,
  PRIMARY KEY (tenant_id, marker_id)
);

CREATE TABLE resource_commitment (
  tenant_id uuid NOT NULL REFERENCES tenant (tenant_id),
  commitment_id uuid NOT NULL,
  resource_kind text NOT NULL CHECK (resource_kind IN ('driver', 'vehicle')),
  resource_id uuid NOT NULL,
  during tstzrange NOT NULL,
  PRIMARY KEY (tenant_id, commitment_id),
  CONSTRAINT resource_commitment_no_overlap EXCLUDE USING gist (
    resource_kind WITH =,
    resource_id WITH =,
    during WITH &&
  )
);

CREATE TABLE command_receipt (
  tenant_id uuid NOT NULL REFERENCES tenant (tenant_id),
  actor_id uuid NOT NULL REFERENCES person (person_id),
  command_id uuid NOT NULL,
  payload_digest text NOT NULL,
  result jsonb NOT NULL,
  committed_version integer NOT NULL,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, actor_id, command_id)
);

CREATE TABLE domain_outbox (
  tenant_id uuid NOT NULL REFERENCES tenant (tenant_id),
  outbox_id uuid NOT NULL,
  command_id uuid NOT NULL,
  intent text NOT NULL,
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL,
  handed_off_at timestamptz,
  PRIMARY KEY (tenant_id, outbox_id)
);

CREATE TABLE auth_session (
  session_id uuid PRIMARY KEY,
  person_id uuid NOT NULL,
  tenant_id uuid NOT NULL,
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  FOREIGN KEY (tenant_id, person_id) REFERENCES membership (tenant_id, person_id)
);

CREATE OR REPLACE FUNCTION seats_set_context(
  p_tenant uuid,
  p_actor uuid,
  p_capabilities text
) RETURNS void
LANGUAGE plpgsql
AS $body$
BEGIN
  PERFORM set_config('seats.tenant_id', p_tenant::text, true);
  PERFORM set_config('seats.actor_id', p_actor::text, true);
  PERFORM set_config('seats.capabilities', p_capabilities, true);
END;
$body$;

ALTER TABLE tenant_stream ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_stream FORCE ROW LEVEL SECURITY;
ALTER TABLE tenant_marker ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_marker FORCE ROW LEVEL SECURITY;
ALTER TABLE resource_commitment ENABLE ROW LEVEL SECURITY;
ALTER TABLE resource_commitment FORCE ROW LEVEL SECURITY;
ALTER TABLE command_receipt ENABLE ROW LEVEL SECURITY;
ALTER TABLE command_receipt FORCE ROW LEVEL SECURITY;
ALTER TABLE domain_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE domain_outbox FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_stream_isolation ON tenant_stream
  USING (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid);

CREATE POLICY tenant_marker_isolation ON tenant_marker
  USING (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid);

CREATE POLICY resource_commitment_isolation ON resource_commitment
  USING (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid);

CREATE POLICY command_receipt_isolation ON command_receipt
  USING (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid);

CREATE POLICY domain_outbox_isolation ON domain_outbox
  USING (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid);

GRANT USAGE ON SCHEMA public TO seats_app;
GRANT SELECT ON person, tenant, membership, auth_session TO seats_app;
GRANT SELECT, INSERT, UPDATE ON tenant_stream, tenant_marker, resource_commitment, command_receipt, domain_outbox TO seats_app;
GRANT EXECUTE ON FUNCTION seats_set_context(uuid, uuid, text) TO seats_app;
