-- WP-01 attempt 2. Upgrades the 0001 schema of foundation candidate 4ce23c6 in place; tenant rows
-- (person, tenant, membership, stream, markers, commitments, receipts, outbox) are retained.

-- 0001's bearer-token sessions are replaced by Better Auth sessions below. Dropping the table
-- revokes every old token: none of them may authenticate after the upgrade.
DROP TABLE auth_session;

-- Better Auth identity tables (better-auth 1.7.7, phone-number plugin), snake_case through the
-- adapter's field map in apps/api/src/bootstrap/auth.ts. Shape copied from Better Auth's own
-- migration compiler; the drift test fails if the library expects anything else.
-- Global identity: no tenant column and no RLS. Holding one grants no ward data.
CREATE TABLE identity_user (
  id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL PRIMARY KEY,
  name text NOT NULL,
  email text NOT NULL UNIQUE,
  email_verified boolean NOT NULL,
  image text,
  created_at timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  updated_at timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  phone_number text UNIQUE,
  phone_number_verified boolean
);

CREATE TABLE identity_session (
  id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL PRIMARY KEY,
  expires_at timestamptz NOT NULL,
  token text NOT NULL UNIQUE,
  created_at timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  updated_at timestamptz NOT NULL,
  ip_address text,
  user_agent text,
  user_id uuid NOT NULL REFERENCES identity_user (id) ON DELETE CASCADE
);

CREATE TABLE identity_account (
  id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL PRIMARY KEY,
  account_id text NOT NULL,
  provider_id text NOT NULL,
  user_id uuid NOT NULL REFERENCES identity_user (id) ON DELETE CASCADE,
  access_token text,
  refresh_token text,
  id_token text,
  access_token_expires_at timestamptz,
  refresh_token_expires_at timestamptz,
  scope text,
  password text,
  created_at timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  updated_at timestamptz NOT NULL
);

CREATE TABLE identity_verification (
  id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL PRIMARY KEY,
  identifier text NOT NULL,
  value text NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  updated_at timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE INDEX identity_session_user_id_idx ON identity_session (user_id);
CREATE INDEX identity_account_user_id_idx ON identity_account (user_id);
CREATE INDEX identity_verification_identifier_idx ON identity_verification (identifier);

-- The only bridge from an authenticated identity to a domain person. Written by an explicit,
-- reviewed domain action (WP-02 enrollment/claim), never by sign-in and never by phone match.
CREATE TABLE person_auth_link (
  person_id uuid PRIMARY KEY REFERENCES person (person_id),
  auth_user_id uuid NOT NULL UNIQUE REFERENCES identity_user (id) ON DELETE CASCADE,
  linked_at timestamptz NOT NULL,
  revoked_at timestamptz
);

-- Worker role: no RLS bypass. It reads and relays the application outbox across tenants through
-- one explicit policy, and owns pg-boss's private schema. It gets no other tenant table.
DO $body$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'seats_worker') THEN
    CREATE ROLE seats_worker LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$body$;

CREATE SCHEMA pgboss AUTHORIZATION seats_worker;
REVOKE ALL ON SCHEMA pgboss FROM PUBLIC;

CREATE POLICY domain_outbox_worker_relay ON domain_outbox
  FOR ALL TO seats_worker
  USING (true)
  WITH CHECK (true);

GRANT USAGE ON SCHEMA public TO seats_worker;
GRANT SELECT ON domain_outbox TO seats_worker;
GRANT UPDATE (handed_off_at) ON domain_outbox TO seats_worker;

GRANT SELECT, INSERT, UPDATE, DELETE ON identity_user, identity_session, identity_account, identity_verification TO seats_app;
GRANT SELECT ON person_auth_link TO seats_app;
