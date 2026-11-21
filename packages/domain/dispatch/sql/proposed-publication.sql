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
  FOREIGN KEY (tenant_id, person_id) REFERENCES membership (tenant_id, person_id)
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
  FOREIGN KEY (tenant_id, subject_person_id) REFERENCES membership (tenant_id, person_id),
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
-- canonical dispatch proof must recheck subject membership in the linked routes
-- and the audience-specific right to coordinate every subject.
CREATE TABLE dispatch_notice_subject (
 tenant_id uuid NOT NULL,
 source_outbox_id uuid NOT NULL,
 person_id uuid NOT NULL,
 PRIMARY KEY(tenant_id,source_outbox_id,person_id),
 FOREIGN KEY(tenant_id,source_outbox_id) REFERENCES dispatch_publication_notice(tenant_id,outbox_id),
 FOREIGN KEY(tenant_id,person_id) REFERENCES membership(tenant_id,person_id)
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
