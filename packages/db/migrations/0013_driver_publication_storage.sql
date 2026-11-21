-- Foundation 0013 candidate: closed publication/planning/offer timing storage.
-- Apply as ONE migration transaction. Existing requests/receipts/outbox remain.
-- Profiles are subjects; requesting/declaring/driving principals remain members.
-- Any legacy subject missing its tenant profile fails validation and rolls back
-- this entire migration. No backfill, invented membership/profile or cleanup.
ALTER TABLE request_person DROP CONSTRAINT request_person_tenant_id_person_id_fkey;
ALTER TABLE request_person ADD CONSTRAINT request_person_subject_profile_fkey
 FOREIGN KEY(tenant_id,person_id) REFERENCES people_profile(tenant_id,person_id);
ALTER TABLE supply_offer_leg_ride_along DROP CONSTRAINT supply_offer_leg_ride_along_tenant_id_person_id_fkey;
ALTER TABLE supply_offer_leg_ride_along ADD CONSTRAINT supply_ride_along_subject_profile_fkey
 FOREIGN KEY(tenant_id,person_id) REFERENCES people_profile(tenant_id,person_id);

-- Source segment: D48 repaired publication ledger
-- PROPOSED ONLY / D32 T4-a1. NOT a numbered migration; SQL NOTRUN.
-- INT4 must reconcile/review with D33 notice storage and current purpose authority.
-- Requires exact 0001-0008 core, including membership and supply commitments.
-- RLS below is tenant isolation only, NOT leader/matching-purpose authorization.
-- This adds storage/constraints. Concrete authenticated transaction wiring,
-- policy/config authority and grant expiry selection are still missing inputs.

ALTER TABLE occurrence ADD COLUMN publication_revision integer NOT NULL DEFAULT 0
  CHECK (publication_revision >= 0);

CREATE TABLE dispatch_proposal (
  tenant_id uuid NOT NULL,
  occurrence_id uuid NOT NULL,
  proposal_id uuid NOT NULL,
  tenant_version integer NOT NULL CHECK (tenant_version >= 0),
  input_version integer NOT NULL CHECK (input_version >= 0),
  progress_version integer NOT NULL CHECK (progress_version >= 0),
  occurrence_revision integer NOT NULL CHECK (occurrence_revision >= 1),
  previous_plan_revision integer NOT NULL CHECK (previous_plan_revision >= 0),
  policy_revision text NOT NULL CHECK (btrim(policy_revision) <> ''),
  config_revision text NOT NULL CHECK (btrim(config_revision) <> ''),
  seed double precision NOT NULL CHECK (seed > '-Infinity'::float8 AND seed < 'Infinity'::float8),
  candidate_fingerprint text NOT NULL CHECK (btrim(candidate_fingerprint) <> ''),
  result jsonb NOT NULL CHECK (jsonb_typeof(result) = 'object'),
  publication_mode text NOT NULL CHECK (publication_mode IN ('weekly_automatic','leader_event')),
  created_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, occurrence_id, proposal_id),
  FOREIGN KEY (tenant_id, occurrence_id) REFERENCES occurrence (tenant_id, occurrence_id)
);
-- seats_app gets INSERT/SELECT only: proposal IDs cannot upsert altered bytes.

CREATE TABLE dispatch_plan (
  tenant_id uuid NOT NULL,
  occurrence_id uuid NOT NULL,
  plan_id uuid NOT NULL,
  plan_revision integer NOT NULL CHECK (plan_revision >= 1),
  proposal_id uuid NOT NULL,
  published_by uuid NOT NULL,
  published_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, plan_id),
  UNIQUE (tenant_id, occurrence_id, plan_id),
  UNIQUE (tenant_id, occurrence_id, plan_revision),
  UNIQUE (tenant_id, plan_id, plan_revision),
  FOREIGN KEY (tenant_id, occurrence_id, proposal_id)
    REFERENCES dispatch_proposal (tenant_id, occurrence_id, proposal_id),
  FOREIGN KEY (tenant_id, published_by) REFERENCES membership (tenant_id, person_id)
);

-- Composite associations prevent a route pointing at another occurrence, driver,
-- physical car or commitment pair. Extend existing references, do not reserve
-- overlapping duplicates of supply_offer_leg's driver/vehicle commitments.
ALTER TABLE supply_offer ADD CONSTRAINT dispatch_offer_identity
  UNIQUE (tenant_id, offer_id, occurrence_id, driver_person_id, vehicle_id);
ALTER TABLE supply_offer_leg ADD CONSTRAINT dispatch_offer_commitment_pair
  UNIQUE (tenant_id, offer_id, leg, driver_commitment_id, vehicle_commitment_id);
-- Freeze the request's booked pickup per immutable version. A later request
-- revision may select another snapshot without mutating/blocking old assignments.
CREATE TABLE dispatch_request_revision (
  tenant_id uuid NOT NULL,
  request_id uuid NOT NULL,
  request_version integer NOT NULL CHECK (request_version >= 1),
  occurrence_id uuid NOT NULL,
  pickup_snapshot_id uuid NOT NULL,
  captured_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, request_id, request_version),
  UNIQUE (tenant_id, request_id, request_version, occurrence_id, pickup_snapshot_id),
  FOREIGN KEY (tenant_id, request_id, occurrence_id) REFERENCES ride_request (tenant_id, request_id, occurrence_id),
  FOREIGN KEY (tenant_id, pickup_snapshot_id) REFERENCES pickup_snapshot (tenant_id, snapshot_id)
);

CREATE TABLE dispatch_route (
  tenant_id uuid NOT NULL,
  occurrence_id uuid NOT NULL,
  plan_id uuid NOT NULL,
  route_id uuid NOT NULL,
  offer_id uuid NOT NULL,
  direction text NOT NULL CHECK (direction IN ('outbound', 'return')),
  driver_person_id uuid NOT NULL,
  vehicle_id uuid NOT NULL,
  driver_commitment_id uuid NOT NULL,
  vehicle_commitment_id uuid NOT NULL,
  candidate_id text NOT NULL CHECK (btrim(candidate_id) <> ''),
  added_minutes double precision NOT NULL CHECK (added_minutes > '-Infinity'::float8 AND added_minutes < 'Infinity'::float8),
  timing_quality text NOT NULL CHECK (timing_quality IN ('exact', 'different_hour', 'stale')),
  PRIMARY KEY (tenant_id, route_id),
  UNIQUE (tenant_id, route_id, occurrence_id, direction),
  UNIQUE (tenant_id, route_id, plan_id, driver_person_id),
  UNIQUE (tenant_id, route_id, plan_id),
  UNIQUE (tenant_id, plan_id, offer_id, direction),
  FOREIGN KEY (tenant_id, occurrence_id, plan_id) REFERENCES dispatch_plan (tenant_id, occurrence_id, plan_id),
  FOREIGN KEY (tenant_id, offer_id, occurrence_id, driver_person_id, vehicle_id)
    REFERENCES supply_offer (tenant_id, offer_id, occurrence_id, driver_person_id, vehicle_id),
  FOREIGN KEY (tenant_id, offer_id, direction, driver_commitment_id, vehicle_commitment_id)
    REFERENCES supply_offer_leg (tenant_id, offer_id, leg, driver_commitment_id, vehicle_commitment_id)
);

CREATE TABLE dispatch_assignment_leg (
  tenant_id uuid NOT NULL,
  assignment_id uuid NOT NULL,
  occurrence_id uuid NOT NULL,
  route_id uuid NOT NULL,
  request_id uuid NOT NULL,
  request_version integer NOT NULL CHECK (request_version >= 1),
  direction text NOT NULL CHECK (direction IN ('outbound', 'return')),
  -- Refers to the BOOKED pickup snapshot, never the member's latest profile.
  pickup_snapshot_id uuid NOT NULL,
  active boolean NOT NULL,
  PRIMARY KEY (tenant_id, assignment_id),
  UNIQUE (tenant_id, assignment_id, occurrence_id, request_id, direction),
  UNIQUE (tenant_id, assignment_id, route_id),
  FOREIGN KEY (tenant_id, route_id, occurrence_id, direction)
    REFERENCES dispatch_route (tenant_id, route_id, occurrence_id, direction),
  FOREIGN KEY (tenant_id, request_id, direction) REFERENCES request_leg (tenant_id, request_id, leg),
  FOREIGN KEY (tenant_id, request_id, request_version, occurrence_id, pickup_snapshot_id)
    REFERENCES dispatch_request_revision (tenant_id, request_id, request_version, occurrence_id, pickup_snapshot_id),
  FOREIGN KEY (tenant_id, pickup_snapshot_id) REFERENCES pickup_snapshot (tenant_id, snapshot_id)
);
CREATE UNIQUE INDEX dispatch_one_active_request_leg
  ON dispatch_assignment_leg (tenant_id, occurrence_id, request_id, direction) WHERE active;

CREATE TABLE dispatch_assignment_person (
  tenant_id uuid NOT NULL,
  assignment_id uuid NOT NULL,
  occurrence_id uuid NOT NULL,
  request_id uuid NOT NULL,
  direction text NOT NULL,
  person_id uuid NOT NULL,
  active boolean NOT NULL,
  PRIMARY KEY (tenant_id, assignment_id, person_id),
  FOREIGN KEY (tenant_id, assignment_id, occurrence_id, request_id, direction)
    REFERENCES dispatch_assignment_leg (tenant_id, assignment_id, occurrence_id, request_id, direction),
  FOREIGN KEY (tenant_id, request_id, person_id, direction)
    REFERENCES request_rider_leg (tenant_id, request_id, person_id, leg)
);
CREATE UNIQUE INDEX dispatch_one_active_person_leg
  ON dispatch_assignment_person (tenant_id, occurrence_id, person_id, direction) WHERE active;
-- Publication/supersession updates parent/person active flags in the SAME Tx;
-- current read queries require BOTH flags. Source activity/consent recheck is mandatory.

CREATE TABLE dispatch_stop (
  tenant_id uuid NOT NULL,
  route_id uuid NOT NULL,
  position integer NOT NULL CHECK (position >= 0),
  place_id text NOT NULL CHECK (btrim(place_id) <> ''),
  place_revision integer NOT NULL CHECK (place_revision >= 0),
  offset_minutes double precision NOT NULL CHECK (offset_minutes >= 0 AND offset_minutes < 'Infinity'::float8),
  PRIMARY KEY (tenant_id, route_id, position),
  FOREIGN KEY (tenant_id, route_id) REFERENCES dispatch_route (tenant_id, route_id)
);
CREATE TABLE dispatch_segment_occupant (
  tenant_id uuid NOT NULL,
  route_id uuid NOT NULL,
  segment_index integer NOT NULL CHECK (segment_index >= 0),
  person_id uuid NOT NULL,
  occupant_role text NOT NULL CHECK (occupant_role IN ('rider', 'ride_along')),
  PRIMARY KEY (tenant_id, route_id, segment_index, person_id),
  FOREIGN KEY (tenant_id, route_id) REFERENCES dispatch_route (tenant_id, route_id),
  FOREIGN KEY (tenant_id, person_id) REFERENCES people_profile (tenant_id, person_id)
);

CREATE TABLE dispatch_contact_grant (
  tenant_id uuid NOT NULL,
  assignment_id uuid NOT NULL,
  subject_person_id uuid NOT NULL,
  driver_person_id uuid NOT NULL,
  contact_revision text NOT NULL CHECK (btrim(contact_revision) <> ''),
  authority_revision text NOT NULL CHECK (btrim(authority_revision) <> ''),
  granted_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  PRIMARY KEY (tenant_id, assignment_id, subject_person_id, driver_person_id),
  CHECK (expires_at > granted_at),
  FOREIGN KEY (tenant_id, assignment_id) REFERENCES dispatch_assignment_leg (tenant_id, assignment_id),
  FOREIGN KEY (tenant_id, subject_person_id) REFERENCES people_profile (tenant_id, person_id),
  FOREIGN KEY (tenant_id, driver_person_id) REFERENCES membership (tenant_id, person_id)
);
-- No numeric expiry default is selected here. Current-authority access checks
-- must also validate active assignment/driver/subject/contact epochs on every read.

CREATE TABLE dispatch_publication_notice (
  tenant_id uuid NOT NULL,
  occurrence_id uuid NOT NULL,
  plan_id uuid NOT NULL,
  outbox_id uuid NOT NULL,
  logical_key text NOT NULL CHECK (btrim(logical_key) <> ''),
  recipient_person_id uuid NOT NULL,
  recipient_audience text NOT NULL CHECK(recipient_audience IN ('driver','requester','companionship')),
  contact_revision text NOT NULL CHECK (btrim(contact_revision) <> ''),
  consent_revision text NOT NULL CHECK (btrim(consent_revision) <> ''),
  recipient_authority_revision text NOT NULL CHECK (btrim(recipient_authority_revision) <> ''),
  template text NOT NULL CHECK (btrim(template) <> ''),
  template_version text NOT NULL CHECK (btrim(template_version) <> ''),
  locale text NOT NULL CHECK (locale IN ('en', 'es', 'pt-BR')),
  purpose text NOT NULL CHECK (purpose IN ('assignment', 'changed_assignment', 'cancellation')),
  params jsonb NOT NULL CHECK (jsonb_typeof(params) = 'object'),
  -- BL-042: assignment/cancellation notice does not expire.
  expires_at timestamptz,
  CHECK (purpose = 'changed_assignment' OR expires_at IS NULL),
  PRIMARY KEY (tenant_id, outbox_id),
  UNIQUE (tenant_id, logical_key),
  FOREIGN KEY (tenant_id, occurrence_id, plan_id) REFERENCES dispatch_plan (tenant_id, occurrence_id, plan_id),
  FOREIGN KEY (tenant_id, outbox_id) REFERENCES domain_outbox (tenant_id, outbox_id),
  FOREIGN KEY (tenant_id, recipient_person_id) REFERENCES membership (tenant_id, person_id)
);
-- SQL does not prove approved template params or permission to send. D33/current
-- recipient checks still exclude assisted subject SMS and honor current STOP.

-- ONE canonical notice/assignment relation; supports a summary notice linking
-- both legs and cancellation of an older assignment, including companionship
-- recipients, without inferring linkage from recipient identity or JSON shape.
CREATE TABLE dispatch_notice_assignment (
  tenant_id uuid NOT NULL,
  source_outbox_id uuid NOT NULL,
  assignment_id uuid NOT NULL,
  route_id uuid NOT NULL,
  plan_id uuid NOT NULL,
  plan_revision integer NOT NULL CHECK (plan_revision >= 1),
  PRIMARY KEY (tenant_id, source_outbox_id, assignment_id),
  FOREIGN KEY (tenant_id, source_outbox_id) REFERENCES dispatch_publication_notice (tenant_id, outbox_id),
  FOREIGN KEY (tenant_id, assignment_id, route_id) REFERENCES dispatch_assignment_leg (tenant_id, assignment_id, route_id),
  FOREIGN KEY (tenant_id, route_id, plan_id) REFERENCES dispatch_route (tenant_id, route_id, plan_id),
  FOREIGN KEY (tenant_id, plan_id, plan_revision) REFERENCES dispatch_plan (tenant_id, plan_id, plan_revision)
);

-- Recipient is not the same axis as subjects described by the notice. Current
-- canonical dispatch proof must recheck subject presence in the linked routes
-- and the audience-specific right to coordinate every subject.
CREATE TABLE dispatch_notice_subject (
 tenant_id uuid NOT NULL,
 source_outbox_id uuid NOT NULL,
 person_id uuid NOT NULL,
 PRIMARY KEY(tenant_id,source_outbox_id,person_id),
 FOREIGN KEY(tenant_id,source_outbox_id) REFERENCES dispatch_publication_notice(tenant_id,outbox_id),
 FOREIGN KEY(tenant_id,person_id) REFERENCES people_profile(tenant_id,person_id)
);

CREATE TABLE dispatch_publication_audit (
  tenant_id uuid NOT NULL,
  audit_id uuid NOT NULL,
  plan_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  event_class text NOT NULL CHECK (event_class IN ('published', 'superseded', 'grant_revoked')),
  recorded_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, audit_id),
  FOREIGN KEY (tenant_id, plan_id) REFERENCES dispatch_plan (tenant_id, plan_id),
  FOREIGN KEY (tenant_id, actor_id) REFERENCES membership (tenant_id, person_id)
);

-- An ACK is a separate observed driver action, never inferred from publication,
-- message submission, delivery or opening a card. Command idempotency stays in
-- command_receipt; a current server driver-purpose adapter must authorize writes.
CREATE TABLE dispatch_driver_ack (
  tenant_id uuid NOT NULL,
  plan_id uuid NOT NULL,
  route_id uuid NOT NULL,
  driver_person_id uuid NOT NULL,
  command_id uuid NOT NULL,
  acknowledged_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, route_id, driver_person_id),
  FOREIGN KEY (tenant_id, route_id, plan_id, driver_person_id)
    REFERENCES dispatch_route (tenant_id, route_id, plan_id, driver_person_id),
  FOREIGN KEY (tenant_id, driver_person_id) REFERENCES membership (tenant_id, person_id)
);

DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'dispatch_proposal', 'dispatch_plan', 'dispatch_route', 'dispatch_request_revision', 'dispatch_assignment_leg',
    'dispatch_assignment_person', 'dispatch_stop', 'dispatch_segment_occupant',
    'dispatch_contact_grant', 'dispatch_publication_notice', 'dispatch_notice_assignment', 'dispatch_notice_subject', 'dispatch_publication_audit', 'dispatch_driver_ack'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', table_name);
    EXECUTE format('CREATE POLICY %I ON %I USING (tenant_id = nullif(current_setting(''seats.tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = nullif(current_setting(''seats.tenant_id'', true), '''')::uuid)', table_name || '_isolation', table_name);
    EXECUTE format('GRANT SELECT, INSERT ON %I TO seats_app', table_name);
  END LOOP;
END $$;
GRANT UPDATE (active) ON dispatch_assignment_leg, dispatch_assignment_person TO seats_app;
GRANT UPDATE (revoked_at) ON dispatch_contact_grant TO seats_app;
-- No PUBLIC/worker grants, RLS exemptions, provider calls, credential data,
-- mutation of the old migrations, destructive cleanup or policy-duration default.

-- Source segment: D48 canonical planning context/matrix
-- D48/T6 proposed additive storage ONLY, NOT applied or numbered.
-- Foundation owns promotion after independent substantive review.
-- No acceptance record, operator identity, timing/consent default or fixture is
-- created here. App/worker cannot manufacture acceptance/configuration by write.
CREATE TABLE dispatch_policy_acceptance (
 tenant_id uuid NOT NULL REFERENCES tenant(tenant_id),
 policy_digest text NOT NULL CHECK (policy_digest ~ '^[0-9a-f]{64}$'),
 policy_content jsonb NOT NULL CHECK (jsonb_typeof(policy_content)='object'),
 accepted_by uuid NOT NULL REFERENCES identity_user(id),
 accepted_at timestamptz NOT NULL,
 acceptance_authority_ref text NOT NULL CHECK (btrim(acceptance_authority_ref)<>''),
 PRIMARY KEY(tenant_id,policy_digest)
);
-- One canonical stored matrix, referenced by configuration. Edition and digest
-- are independent of aggregate occurrence input. Provisioner inserts a new
-- immutable edition; it never updates cell bytes beneath an existing revision.
CREATE TABLE dispatch_recorded_matrix (
 tenant_id uuid NOT NULL REFERENCES tenant(tenant_id),
 matrix_revision text NOT NULL CHECK(btrim(matrix_revision)<>''),
 matrix_digest text NOT NULL CHECK(matrix_digest ~ '^[0-9a-f]{64}$'),
 source_authority_ref text NOT NULL CHECK(btrim(source_authority_ref)<>''),
 venue_place_id text NOT NULL CHECK(btrim(venue_place_id)<>''),
 venue_place_revision integer NOT NULL CHECK(venue_place_revision>=0),
 matrix_profile text NOT NULL CHECK(btrim(matrix_profile)<>''),
 matrix_entries jsonb NOT NULL CHECK(jsonb_typeof(matrix_entries)='array'),
 matrix_provenance text NOT NULL CHECK(matrix_provenance IN('synthetic_external_estimate','provider_record')),
 PRIMARY KEY(tenant_id,matrix_revision)
);
CREATE TABLE dispatch_planning_context (
 tenant_id uuid NOT NULL,
 occurrence_id uuid NOT NULL,
 -- Provenance epoch at configuration provisioning, NOT a planning permission.
 source_input_version integer NOT NULL CHECK(source_input_version>=0),
 config_revision text NOT NULL CHECK(btrim(config_revision)<>''),
 config_authority_ref text NOT NULL CHECK(btrim(config_authority_ref)<>''),
 policy_digest text NOT NULL,
 held boolean NOT NULL,
 event_publish_before timestamptz,
 matrix_revision text NOT NULL,
 detour_threshold_minutes double precision NOT NULL CHECK(detour_threshold_minutes>0 AND detour_threshold_minutes<'Infinity'::float8),
 max_parties_per_route integer NOT NULL CHECK(max_parties_per_route>0),
 enumeration_budget integer NOT NULL CHECK(enumeration_budget>=0),
 compute_budget_ms double precision NOT NULL CHECK(compute_budget_ms>=0 AND compute_budget_ms<'Infinity'::float8),
 seed double precision NOT NULL CHECK(seed>'-Infinity'::float8 AND seed<'Infinity'::float8),
 PRIMARY KEY(tenant_id,occurrence_id),
 FOREIGN KEY(tenant_id,occurrence_id) REFERENCES occurrence(tenant_id,occurrence_id),
 FOREIGN KEY(tenant_id,policy_digest) REFERENCES dispatch_policy_acceptance(tenant_id,policy_digest),
 FOREIGN KEY(tenant_id,matrix_revision) REFERENCES dispatch_recorded_matrix(tenant_id,matrix_revision)
);
-- Provisioning/config/source writers join canonical authority then the same
-- occurrence/input guards as demand/supply/publication. A changed source/config
-- selects a new edition/revision and bumps occurrence.input_version. Aggregate
-- demand/supply changes do NOT repin or mutate source_input_version/matrix bytes.
-- Current planning tuples are copied under those guards; proposal persists the
-- aggregate input and effective config+matrix identity. No duplicate matrix,
-- acceptance record, empty authority state or default timing is created here.
DO $$ DECLARE name text; BEGIN
 FOREACH name IN ARRAY ARRAY['dispatch_policy_acceptance','dispatch_recorded_matrix','dispatch_planning_context'] LOOP
  EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',name);
  EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',name);
  EXECUTE format('CREATE POLICY %I ON %I USING (tenant_id=NULLIF(current_setting(''seats.tenant_id'',true),'''')::uuid)',name||'_isolation',name);
  EXECUTE format('GRANT SELECT ON %I TO seats_app',name);
 END LOOP;
END $$;

-- Source segment: D50 accepted008 stored timing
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

-- Source segment: D48 assignment normalized timing
-- D48/T6 proposed source delta, not numbered/applied. Depends on the single
-- dispatch schema + D50 exact supply_offer_leg.timing_fact_id source link.
-- Legacy/late rows may be unnormalized; readers must return unavailable for them.
-- No numeric policy/default or fictitious promise is created by this migration.
ALTER TABLE dispatch_assignment_leg
 ADD COLUMN stop_position integer CHECK(stop_position>=0),
 ADD COLUMN timing_departure_at timestamptz,
 ADD COLUMN promised_pickup_offset_minutes double precision CHECK(promised_pickup_offset_minutes>=0 AND promised_pickup_offset_minutes<'Infinity'::float8),
 ADD COLUMN promised_dropoff_offset_minutes double precision CHECK(promised_dropoff_offset_minutes>=0 AND promised_dropoff_offset_minutes<'Infinity'::float8),
 ADD COLUMN ready_from_at timestamptz,
 ADD COLUMN ready_until_at timestamptz,
 ADD COLUMN promised_leg_end_at timestamptz,
 ADD COLUMN timing_timezone text,
 ADD COLUMN timing_fact_id uuid,
 ADD COLUMN timing_source_revision integer CHECK(timing_source_revision>=1),
 ADD COLUMN timing_matrix_revision text,
 ADD COLUMN timing_matrix_digest text CHECK(timing_matrix_digest ~ '^[0-9a-f]{64}$'),
 ADD COLUMN timing_effective_config_revision text CHECK(timing_effective_config_revision ~ '^[0-9a-f]{64}$'),
 ADD COLUMN timing_policy_revision text,
 ADD COLUMN timing_policy_source_ref text,
 ADD COLUMN timing_qualification text CHECK(timing_qualification IN('synthetic-fixture','accepted-configuration')),
 ADD COLUMN timing_projection_revision text CHECK(timing_projection_revision ~ '^[0-9a-f]{64}$'),
 ADD COLUMN timing_revoked_at timestamptz,
 ADD CONSTRAINT dispatch_assignment_timing_source FOREIGN KEY(tenant_id,timing_fact_id)
   REFERENCES supply_fixture_timing_fact(tenant_id,fact_id),
 ADD CONSTRAINT dispatch_assignment_timing_stop FOREIGN KEY(tenant_id,route_id,stop_position)
   REFERENCES dispatch_stop(tenant_id,route_id,position),
 ADD CONSTRAINT dispatch_assignment_timing_window CHECK(ready_from_at<=ready_until_at AND ready_until_at<=promised_leg_end_at);
-- A source-normalized tuple is inserted/updated with the causing publication,
-- before disclosures/outbox. Superseded assignment.active=false denies current
-- reads; timing_revoked_at is an additional restrictive signal, never permission.
-- Current reader checks every source/policy/plan/recipient epoch after authority.

