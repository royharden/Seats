-- Actor/scope/object/time only. No address, name, phone, note or credential.
-- A committed row records an authorized driver-card address release attempt;
-- it does not establish that a response arrived or a person viewed the screen.
-- Retention/deletion of minimal audit metadata needs the accepted versioned
-- retention policy; this migration selects no duration or blanket exception.

ALTER TABLE dispatch_assignment_leg ADD CONSTRAINT dispatch_audit_assignment_identity
  UNIQUE (tenant_id, assignment_id, occurrence_id, route_id, request_id,
          request_version, direction, pickup_snapshot_id);

CREATE TABLE driver_card_address_access (
  tenant_id uuid NOT NULL,
  access_id uuid NOT NULL DEFAULT gen_random_uuid(),
  occurrence_id uuid NOT NULL,
  assignment_id uuid NOT NULL,
  route_id uuid NOT NULL,
  plan_id uuid NOT NULL,
  plan_revision integer NOT NULL CHECK (plan_revision >= 1 AND plan_revision < 2147483647),
  request_id uuid NOT NULL,
  request_version integer NOT NULL CHECK (request_version >= 1 AND request_version < 2147483647),
  direction text NOT NULL CHECK (direction IN ('outbound', 'return')),
  pickup_snapshot_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  event_kind text NOT NULL DEFAULT 'driver-card-address-release'
    CHECK (event_kind = 'driver-card-address-release'),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp() CHECK (isfinite(recorded_at)),
  PRIMARY KEY (tenant_id, access_id),
  FOREIGN KEY (tenant_id, assignment_id, occurrence_id, route_id, request_id,
               request_version, direction, pickup_snapshot_id)
    REFERENCES dispatch_assignment_leg
      (tenant_id, assignment_id, occurrence_id, route_id, request_id,
       request_version, direction, pickup_snapshot_id),
  FOREIGN KEY (tenant_id, route_id, occurrence_id, direction)
    REFERENCES dispatch_route (tenant_id, route_id, occurrence_id, direction),
  FOREIGN KEY (tenant_id, route_id, plan_id, actor_id)
    REFERENCES dispatch_route (tenant_id, route_id, plan_id, driver_person_id),
  FOREIGN KEY (tenant_id, plan_id, plan_revision)
    REFERENCES dispatch_plan (tenant_id, plan_id, plan_revision)
);

CREATE INDEX driver_card_address_access_scope_time
  ON driver_card_address_access (tenant_id, actor_id, occurrence_id, recorded_at);

REVOKE ALL ON driver_card_address_access FROM PUBLIC, seats_worker, seats_app;
ALTER TABLE driver_card_address_access ENABLE ROW LEVEL SECURITY;
ALTER TABLE driver_card_address_access FORCE ROW LEVEL SECURITY;
CREATE POLICY driver_card_address_access_own_read ON driver_card_address_access
  FOR SELECT TO seats_app
  USING (tenant_id = nullif(current_setting('seats.tenant_id', true), '')::uuid
    AND actor_id = nullif(current_setting('seats.actor_id', true), '')::uuid);
CREATE POLICY driver_card_address_access_own_append ON driver_card_address_access
  FOR INSERT TO seats_app
  WITH CHECK (tenant_id = nullif(current_setting('seats.tenant_id', true), '')::uuid
    AND actor_id = nullif(current_setting('seats.actor_id', true), '')::uuid);
-- RETURNING needs SELECT; policy limits even metadata to this actual actor/ward.
GRANT SELECT ON driver_card_address_access TO seats_app;
-- App cannot choose an access id, event description or timestamp, nor mutate it.
GRANT INSERT (tenant_id, occurrence_id, assignment_id, route_id, plan_id,
  plan_revision, request_id, request_version, direction, pickup_snapshot_id, actor_id)
  ON driver_card_address_access TO seats_app;
