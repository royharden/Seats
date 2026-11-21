-- D50/T6 proposal. Foundation alone numbers/applies/seeds after independent review.
-- Depends on reviewed dispatch_planning_context, the sole matrix/config home.
-- Disposable synthetic scenario facts ONLY: no production provider/leader authority.
-- No row/default is created. App may read; it cannot manufacture timing facts.
CREATE TABLE supply_fixture_timing_fact (
 tenant_id uuid NOT NULL,
 fact_id uuid NOT NULL,
 fixture_ref text NOT NULL CHECK (btrim(fixture_ref)<>''),
 authority_ref text NOT NULL CHECK (btrim(authority_ref)<>''),
 source_revision integer NOT NULL CHECK (source_revision>=1),
 occurrence_id uuid NOT NULL,
 occurrence_revision integer NOT NULL CHECK (occurrence_revision>=1),
 -- Provenance epoch only. Aggregate demand/offer edits do not change geometry.
 source_input_version integer NOT NULL CHECK (source_input_version>=0),
 config_revision text NOT NULL CHECK (btrim(config_revision)<>''),
 config_authority_ref text NOT NULL CHECK (btrim(config_authority_ref)<>''),
 effective_config_revision text NOT NULL CHECK (effective_config_revision ~ '^[0-9a-f]{64}$'),
 matrix_revision text NOT NULL CHECK (btrim(matrix_revision)<>''),
 matrix_digest text NOT NULL CHECK (matrix_digest ~ '^[0-9a-f]{64}$'),
 matrix_source_authority_ref text NOT NULL CHECK (btrim(matrix_source_authority_ref)<>''),
 driver_person_id uuid NOT NULL,
 vehicle_id uuid NOT NULL,
 vehicle_revision integer NOT NULL CHECK (vehicle_revision>=1),
 household_id uuid NOT NULL,
 household_revision integer NOT NULL CHECK (household_revision>=0),
 setup_updated_at timestamptz NOT NULL,
 leg text NOT NULL CHECK (leg IN ('outbound','return')),
 start_point text NOT NULL CHECK (btrim(start_point)<>''),
 earliest_leave time NOT NULL,
 origin_place_id text NOT NULL CHECK (btrim(origin_place_id)<>''),
 origin_place_revision integer NOT NULL CHECK (origin_place_revision>=0),
 destination_place_id text NOT NULL CHECK (btrim(destination_place_id)<>''),
 destination_place_revision integer NOT NULL CHECK (destination_place_revision>=0),
 departure_at timestamptz NOT NULL,
 reservation_from timestamptz NOT NULL,
 reservation_to timestamptz NOT NULL,
 approach_minutes double precision NOT NULL CHECK (approach_minutes>=0 AND approach_minutes<'Infinity'::float8),
 return_minutes double precision NOT NULL CHECK (return_minutes>=0 AND return_minutes<'Infinity'::float8),
 buffer_minutes double precision NOT NULL CHECK (buffer_minutes>=0 AND buffer_minutes<'Infinity'::float8),
 provenance_kind text NOT NULL CHECK (provenance_kind='synthetic_fixture'),
 provenance_ref text NOT NULL CHECK (btrim(provenance_ref)<>''),
 persistence_allowed boolean NOT NULL CHECK (persistence_allowed),
 generated_at timestamptz NOT NULL,
 freshness_expires_at timestamptz NOT NULL,
 PRIMARY KEY (tenant_id,fact_id),
 UNIQUE (tenant_id,fixture_ref,source_revision,occurrence_id,driver_person_id,vehicle_id,leg),
 FOREIGN KEY (tenant_id,occurrence_id) REFERENCES dispatch_planning_context(tenant_id,occurrence_id),
 FOREIGN KEY (tenant_id,matrix_revision) REFERENCES dispatch_recorded_matrix(tenant_id,matrix_revision),
 FOREIGN KEY (tenant_id,driver_person_id) REFERENCES membership(tenant_id,person_id),
 FOREIGN KEY (tenant_id,vehicle_id) REFERENCES supply_vehicle(tenant_id,vehicle_id),
 FOREIGN KEY (vehicle_id) REFERENCES supply_physical_vehicle(vehicle_id),
 FOREIGN KEY (tenant_id,household_id) REFERENCES household(tenant_id,household_id),
 CHECK (freshness_expires_at>generated_at),
 -- Adapter emits canonical millisecond instants; never truncate a finer fact.
 CHECK (date_trunc('milliseconds',reservation_from)=reservation_from AND date_trunc('milliseconds',reservation_to)=reservation_to
   AND date_trunc('milliseconds',departure_at)=departure_at AND date_trunc('milliseconds',generated_at)=generated_at
   AND date_trunc('milliseconds',freshness_expires_at)=freshness_expires_at),
 CHECK (reservation_from<=departure_at AND departure_at<reservation_to),
 CHECK (reservation_from<=departure_at-approach_minutes*interval '1 minute'),
 CHECK (reservation_to>=departure_at+(return_minutes+buffer_minutes)*interval '1 minute')
);
ALTER TABLE supply_fixture_timing_fact ENABLE ROW LEVEL SECURITY;
ALTER TABLE supply_fixture_timing_fact FORCE ROW LEVEL SECURITY;
CREATE POLICY supply_fixture_timing_fact_isolation ON supply_fixture_timing_fact TO seats_app
 USING (tenant_id=NULLIF(current_setting('seats.tenant_id',true),'')::uuid);
GRANT SELECT ON supply_fixture_timing_fact TO seats_app;
-- Persist the validated fact identity at offer commit. Legacy NULL is an honest
-- missing normalized-promise source, never a resource-lower-bound ETA.
ALTER TABLE supply_offer_leg ADD COLUMN timing_fact_id uuid;
ALTER TABLE supply_offer_leg ADD CONSTRAINT supply_offer_leg_timing_fact
 FOREIGN KEY (tenant_id,timing_fact_id) REFERENCES supply_fixture_timing_fact(tenant_id,fact_id);
-- Provisioning changes hold canonical authority/occurrence/input/resource guards,
-- advance affected input/config/source revisions, and replace explicit fact rows.
-- Matrix travel duration is NOT duplicated here: adapter reads the exact canonical
-- context cell and checks interval coverage including approach/return/buffers.
