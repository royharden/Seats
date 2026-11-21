-- Attributed driver reports, not attendance, service completion or qualified routes.
-- Current session/purpose/assigned-driver checks and canonical locks remain in
-- the original-request progress action/core; this migration adds append storage.
CREATE TABLE driver_progress_observation (
  tenant_id uuid NOT NULL,
  occurrence_id uuid NOT NULL,
  assignment_id uuid NOT NULL,
  route_id uuid NOT NULL,
  plan_id uuid NOT NULL,
  direction text NOT NULL CHECK (direction IN ('outbound', 'return')),
  command_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('arrived', 'departed', 'boarded', 'not_here', 'not_boarded', 'alighted')),
  stop_position integer NOT NULL CHECK (stop_position >= 0 AND stop_position < 2147483647),
  person_id uuid,
  occurrence_revision integer NOT NULL CHECK (occurrence_revision >= 1 AND occurrence_revision < 2147483647),
  input_version integer NOT NULL CHECK (input_version >= 0 AND input_version < 2147483647),
  plan_revision integer NOT NULL CHECK (plan_revision >= 1 AND plan_revision < 2147483647),
  progress_version integer NOT NULL CHECK (progress_version >= 1 AND progress_version < 2147483647),
  authority_revision text NOT NULL CHECK (authority_revision ~ '^[0-9a-f]{64}$'),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp() CHECK (isfinite(recorded_at)),
  PRIMARY KEY (tenant_id, actor_id, command_id),
  -- Progress is occurrence-wide, even though every history is leg-scoped.
  UNIQUE (tenant_id, occurrence_id, progress_version),
  CHECK (
    (kind IN ('arrived', 'departed') AND person_id IS NULL)
    OR (kind IN ('boarded', 'not_here', 'not_boarded', 'alighted') AND person_id IS NOT NULL)
  ),
  FOREIGN KEY (tenant_id, assignment_id, route_id)
    REFERENCES dispatch_assignment_leg (tenant_id, assignment_id, route_id),
  FOREIGN KEY (tenant_id, route_id, occurrence_id, direction)
    REFERENCES dispatch_route (tenant_id, route_id, occurrence_id, direction),
  -- The acting principal is the immutable stored route driver.
  FOREIGN KEY (tenant_id, route_id, plan_id, actor_id)
    REFERENCES dispatch_route (tenant_id, route_id, plan_id, driver_person_id),
  FOREIGN KEY (tenant_id, plan_id, plan_revision)
    REFERENCES dispatch_plan (tenant_id, plan_id, plan_revision),
  FOREIGN KEY (tenant_id, route_id, stop_position)
    REFERENCES dispatch_stop (tenant_id, route_id, position),
  -- Profile-only riders/companions are valid subjects. Their assignment-person
  -- row already binds request_rider_leg; they need no account or membership.
  FOREIGN KEY (tenant_id, assignment_id, person_id)
    REFERENCES dispatch_assignment_person (tenant_id, assignment_id, person_id)
);

CREATE INDEX driver_progress_observation_history
  ON driver_progress_observation (tenant_id, occurrence_id, assignment_id, route_id, plan_id, direction, progress_version);

REVOKE ALL ON driver_progress_observation FROM PUBLIC, seats_worker;
ALTER TABLE driver_progress_observation ENABLE ROW LEVEL SECURITY;
ALTER TABLE driver_progress_observation FORCE ROW LEVEL SECURITY;
CREATE POLICY driver_progress_observation_isolation ON driver_progress_observation TO seats_app
  USING (tenant_id = nullif(current_setting('seats.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('seats.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT ON driver_progress_observation TO seats_app;
