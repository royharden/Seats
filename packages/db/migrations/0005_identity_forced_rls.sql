-- Additive repair: global Better Auth identity is available before any ward context.
-- seats_app already has identity CRUD from 0002 and is the trusted auth-service principal.
-- Enable/force RLS while preserving only that existing global service access.
-- This is not end-user row isolation; tenant/domain authorization remains separate.
-- No PUBLIC/worker policy, grants, role membership, or RLS bypass is added.

ALTER TABLE identity_account ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity_account FORCE ROW LEVEL SECURITY;
CREATE POLICY identity_auth_service ON identity_account
  FOR ALL TO seats_app
  USING (true)
  WITH CHECK (true);

ALTER TABLE identity_session ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity_session FORCE ROW LEVEL SECURITY;
CREATE POLICY identity_auth_service ON identity_session
  FOR ALL TO seats_app
  USING (true)
  WITH CHECK (true);

ALTER TABLE identity_user ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity_user FORCE ROW LEVEL SECURITY;
CREATE POLICY identity_auth_service ON identity_user
  FOR ALL TO seats_app
  USING (true)
  WITH CHECK (true);

ALTER TABLE identity_verification ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity_verification FORCE ROW LEVEL SECURITY;
CREATE POLICY identity_auth_service ON identity_verification
  FOR ALL TO seats_app
  USING (true)
  WITH CHECK (true);
