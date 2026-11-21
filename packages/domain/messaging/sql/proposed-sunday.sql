-- Owned WP-06 proposal, NOT a numbered migration or an applied schema.
-- INT4 owns migration adoption. Requires calendar core0006 and proposed-messaging.sql.
CREATE TABLE messaging_sunday_action (
  tenant_id uuid NOT NULL REFERENCES tenant (tenant_id),
  occurrence_id uuid NOT NULL,
  occurrence_revision integer NOT NULL CHECK (occurrence_revision >= 1),
  action_key text NOT NULL,
  due_at timestamptz NOT NULL,
  local_rule text NOT NULL,
  timezone text NOT NULL,
  state text NOT NULL CHECK (state IN ('pending', 'completed', 'superseded', 'expired')),
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, occurrence_id, occurrence_revision, action_key),
  FOREIGN KEY (tenant_id, occurrence_id) REFERENCES occurrence (tenant_id, occurrence_id)
);
ALTER TABLE messaging_sunday_action ENABLE ROW LEVEL SECURITY;
ALTER TABLE messaging_sunday_action FORCE ROW LEVEL SECURITY;
CREATE POLICY messaging_sunday_action_isolation ON messaging_sunday_action
  USING (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE ON messaging_sunday_action TO seats_app;

