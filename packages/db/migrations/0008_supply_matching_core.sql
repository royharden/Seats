-- Reserved 0008: six-table matching supply core, source proposed-supply.sql.
-- Requires 0004 household and 0006 matching calendar occurrence composite keys.
-- Physical vehicle is global: SELECT by owner or authorized current-ward link only.
-- No physical writes, PUBLIC/worker grants, global exemptions or role changes.
-- Rest/asks/outcomes/release workflows remain outside this partial migration.
CREATE TABLE supply_physical_vehicle (
  vehicle_id uuid PRIMARY KEY,
  owner_person_id uuid NOT NULL REFERENCES person (person_id),
  seat_count integer NOT NULL CHECK (seat_count BETWEEN 2 AND 15),
  restraint_positions integer CHECK (restraint_positions >= 0),
  retired_at timestamptz,
  revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  CONSTRAINT supply_physical_vehicle_restraints_fit CHECK (
    restraint_positions IS NULL OR restraint_positions <= seat_count - 1
  )
);

CREATE TABLE supply_vehicle (
  tenant_id uuid NOT NULL REFERENCES tenant (tenant_id),
  vehicle_id uuid NOT NULL REFERENCES supply_physical_vehicle (vehicle_id),
  household_id uuid NOT NULL,
  declared_by uuid NOT NULL,
  label text NOT NULL CHECK (btrim(label) <> ''),
  retired_at timestamptz,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, vehicle_id),
  FOREIGN KEY (tenant_id, household_id) REFERENCES household (tenant_id, household_id),
  FOREIGN KEY (tenant_id, declared_by) REFERENCES membership (tenant_id, person_id)
);

CREATE TABLE supply_driver_setup (
  tenant_id uuid NOT NULL REFERENCES tenant (tenant_id),
  person_id uuid NOT NULL,
  volunteering text NOT NULL CHECK (volunteering IN ('driving', 'not_ready', 'not_volunteering')),
  license_attested_at timestamptz,
  tier text CHECK (
    tier IN ('every_week', 'every_week_with_breaks', 'ask_others_first', 'emergencies_only')
  ),
  rest_switch boolean NOT NULL DEFAULT false,
  driving_vehicle_id uuid,
  default_start_point text CHECK (default_start_point IS NULL OR btrim(default_start_point) <> ''),
  default_earliest_leave time,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, person_id),
  FOREIGN KEY (tenant_id, person_id) REFERENCES membership (tenant_id, person_id),
  FOREIGN KEY (tenant_id, driving_vehicle_id) REFERENCES supply_vehicle (tenant_id, vehicle_id)
);

CREATE TABLE supply_offer (
  tenant_id uuid NOT NULL REFERENCES tenant (tenant_id),
  offer_id uuid NOT NULL,
  occurrence_id uuid NOT NULL,
  sunday date NOT NULL,
  driver_person_id uuid NOT NULL,
  vehicle_id uuid NOT NULL,
  show_phone_on_day boolean NOT NULL DEFAULT false,
  status text NOT NULL CHECK (status IN ('confirmed', 'withdrawn')),
  source text NOT NULL CHECK (
    source IN ('friday_yes', 'reserve_yes', 'resting_yes', 'later_yes', 'leader_recorded_yes')
  ),
  household_revision integer NOT NULL CHECK (household_revision >= 0),
  vehicle_revision integer NOT NULL DEFAULT 1 CHECK (vehicle_revision >= 1),
  start_point text CHECK (start_point IS NULL OR btrim(start_point) <> ''),
  earliest_leave time,
  phase text NOT NULL DEFAULT 'before_cutoff' CHECK (phase IN ('before_cutoff', 'after_cutoff', 'after_late_close')),
  channel text NOT NULL DEFAULT 'app' CHECK (channel IN ('app', 'sms')),
  answered_at timestamptz NOT NULL,
  withdrawn_at timestamptz,
  PRIMARY KEY (tenant_id, offer_id),
  FOREIGN KEY (tenant_id, occurrence_id) REFERENCES occurrence (tenant_id, occurrence_id),
  FOREIGN KEY (tenant_id, driver_person_id) REFERENCES membership (tenant_id, person_id),
  FOREIGN KEY (tenant_id, vehicle_id) REFERENCES supply_vehicle (tenant_id, vehicle_id),
  CONSTRAINT supply_offer_withdrawn_time CHECK ((status = 'withdrawn') = (withdrawn_at IS NOT NULL))
);

CREATE UNIQUE INDEX supply_offer_one_live_per_driver
  ON supply_offer (tenant_id, occurrence_id, driver_person_id)
  WHERE status = 'confirmed';

CREATE TABLE supply_offer_leg (
  tenant_id uuid NOT NULL,
  offer_id uuid NOT NULL,
  leg text NOT NULL CHECK (leg IN ('outbound', 'return')),
  driver_commitment_id uuid NOT NULL,
  vehicle_commitment_id uuid NOT NULL,
  PRIMARY KEY (tenant_id, offer_id, leg),
  FOREIGN KEY (tenant_id, offer_id) REFERENCES supply_offer (tenant_id, offer_id),
  FOREIGN KEY (tenant_id, driver_commitment_id) REFERENCES resource_commitment (tenant_id, commitment_id),
  FOREIGN KEY (tenant_id, vehicle_commitment_id) REFERENCES resource_commitment (tenant_id, commitment_id)
);

CREATE TABLE supply_ride_along (
  tenant_id uuid NOT NULL,
  offer_id uuid NOT NULL,
  position integer NOT NULL CHECK (position >= 1),
  person_id uuid,
  PRIMARY KEY (tenant_id, offer_id, position),
  FOREIGN KEY (tenant_id, offer_id) REFERENCES supply_offer (tenant_id, offer_id),
  FOREIGN KEY (tenant_id, person_id) REFERENCES membership (tenant_id, person_id),
  UNIQUE (tenant_id, offer_id, person_id)
);


ALTER TABLE supply_physical_vehicle ENABLE ROW LEVEL SECURITY;
ALTER TABLE supply_physical_vehicle FORCE ROW LEVEL SECURITY;

ALTER TABLE supply_vehicle ENABLE ROW LEVEL SECURITY;
ALTER TABLE supply_vehicle FORCE ROW LEVEL SECURITY;

ALTER TABLE supply_driver_setup ENABLE ROW LEVEL SECURITY;
ALTER TABLE supply_driver_setup FORCE ROW LEVEL SECURITY;

ALTER TABLE supply_offer ENABLE ROW LEVEL SECURITY;
ALTER TABLE supply_offer FORCE ROW LEVEL SECURITY;

ALTER TABLE supply_offer_leg ENABLE ROW LEVEL SECURITY;
ALTER TABLE supply_offer_leg FORCE ROW LEVEL SECURITY;

ALTER TABLE supply_ride_along ENABLE ROW LEVEL SECURITY;
ALTER TABLE supply_ride_along FORCE ROW LEVEL SECURITY;

CREATE POLICY supply_physical_vehicle_current_read ON supply_physical_vehicle
  FOR SELECT TO seats_app
  USING (owner_person_id = NULLIF(current_setting('seats.actor_id', true), '')::uuid
    OR EXISTS (SELECT 1 FROM supply_vehicle v WHERE v.vehicle_id = supply_physical_vehicle.vehicle_id
      AND v.tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid));

CREATE POLICY supply_vehicle_isolation ON supply_vehicle TO seats_app
  USING (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid);

CREATE POLICY supply_driver_setup_isolation ON supply_driver_setup TO seats_app
  USING (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid);

CREATE POLICY supply_offer_isolation ON supply_offer TO seats_app
  USING (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid);

CREATE POLICY supply_offer_leg_isolation ON supply_offer_leg TO seats_app
  USING (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid);

CREATE POLICY supply_ride_along_isolation ON supply_ride_along TO seats_app
  USING (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid);

GRANT SELECT ON supply_physical_vehicle TO seats_app;
GRANT SELECT, INSERT, UPDATE ON supply_vehicle, supply_driver_setup, supply_offer TO seats_app;
GRANT SELECT, INSERT ON supply_offer_leg, supply_ride_along TO seats_app;
