-- 0007 confirmed demand core: reserved private candidate, NOT applied.
-- Prerequisite: appointed0006 event_series/occurrence, existing0001-0005 foundation/people.
-- Exact six table/index/policy blocks from d04 proposed-demand.sql
-- SHA256 1a31a40f68b40915974f7c2593100ce779883779a0cb79fccaeeede3c56d3e0a.
-- No placeholder/standing/leader tables or new person/equipment policy.

CREATE TABLE pickup_snapshot (
  tenant_id uuid NOT NULL,
  snapshot_id uuid NOT NULL,
  person_id uuid NOT NULL,
  address_line text NOT NULL CHECK (address_line <> ''),
  source text NOT NULL CHECK (source IN ('profile', 'entered')),
  source_revision integer,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, snapshot_id),
  FOREIGN KEY (tenant_id, person_id) REFERENCES membership (tenant_id, person_id),
  CHECK ((source = 'profile') = (source_revision IS NOT NULL))
);

CREATE TABLE ride_request (
  tenant_id uuid NOT NULL,
  request_id uuid NOT NULL,
  occurrence_id uuid NOT NULL,
  requested_by uuid NOT NULL,
  pickup_snapshot_id uuid NOT NULL,
  confirmation_phase text NOT NULL
    CHECK (confirmation_phase IN ('before_ask', 'in_window', 'after_close', 'after_resolve_cutoff', 'standing')),
  version integer NOT NULL CHECK (version >= 1),
  -- The Sunday revision the request was made against; a later revision shows a change notice (BL-025 A3).
  occurrence_revision integer NOT NULL CHECK (occurrence_revision >= 1),
  created_command_id uuid NOT NULL,
  -- Trusted ingress receipt time (contract 03): the intake window is judged on this, not on the
  -- clock after a lock wait. created_at is the commit-side clock.
  received_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, request_id),
  UNIQUE (tenant_id, request_id, occurrence_id),
  FOREIGN KEY (tenant_id, occurrence_id) REFERENCES occurrence (tenant_id, occurrence_id),
  FOREIGN KEY (tenant_id, requested_by) REFERENCES membership (tenant_id, person_id),
  FOREIGN KEY (tenant_id, pickup_snapshot_id) REFERENCES pickup_snapshot (tenant_id, snapshot_id)
);

CREATE TABLE request_person (
  tenant_id uuid NOT NULL,
  request_id uuid NOT NULL,
  person_id uuid NOT NULL,
  PRIMARY KEY (tenant_id, request_id, person_id),
  FOREIGN KEY (tenant_id, request_id) REFERENCES ride_request (tenant_id, request_id),
  FOREIGN KEY (tenant_id, person_id) REFERENCES membership (tenant_id, person_id)
);

CREATE TABLE request_leg (
  tenant_id uuid NOT NULL,
  request_id uuid NOT NULL,
  leg text NOT NULL CHECK (leg IN ('outbound', 'return')),
  intent text NOT NULL CHECK (intent IN ('required', 'declined')),
  -- Receipt of a newly required leg; old answers cannot confirm a later-added return.
  required_from timestamptz,
  state text CHECK (state IN (
    'awaiting_confirmation', 'confirmed', 'excluded_no_reply', 'late_pending', 'assigned', 'unmet', 'cancelled'
  )),
  -- A cancelled leg shows only its reason class (BL-021 A2), never who or why in detail.
  reason_class text CHECK (reason_class IN ('withdrawn', 'answered_no', 'sunday_cancelled')),
  -- The state a leg had when its Sunday was cancelled or marked no meeting, so a restore puts a return
  -- that was with leaders back with leaders (BL-026 G2). Null otherwise.
  pre_cancel_state text CHECK (pre_cancel_state IN (
    'awaiting_confirmation', 'confirmed', 'excluded_no_reply', 'late_pending', 'assigned', 'unmet'
  )),
  PRIMARY KEY (tenant_id, request_id, leg),
  FOREIGN KEY (tenant_id, request_id) REFERENCES ride_request (tenant_id, request_id),
  CHECK ((intent = 'declined') = (state IS NULL)),
  CHECK ((COALESCE(state, '') = 'cancelled') = (reason_class IS NOT NULL))
);

CREATE TABLE request_rider_leg (
  tenant_id uuid NOT NULL,
  request_id uuid NOT NULL,
  person_id uuid NOT NULL,
  leg text NOT NULL CHECK (leg IN ('outbound', 'return')),
  occurrence_id uuid NOT NULL,
  active boolean NOT NULL,
  PRIMARY KEY (tenant_id, request_id, person_id, leg),
  FOREIGN KEY (tenant_id, request_id, person_id) REFERENCES request_person (tenant_id, request_id, person_id),
  FOREIGN KEY (tenant_id, request_id, leg) REFERENCES request_leg (tenant_id, request_id, leg),
  FOREIGN KEY (tenant_id, request_id, occurrence_id) REFERENCES ride_request (tenant_id, request_id, occurrence_id),
  FOREIGN KEY (tenant_id, occurrence_id) REFERENCES occurrence (tenant_id, occurrence_id)
);

CREATE TABLE request_answer (
  tenant_id uuid NOT NULL,
  answer_id uuid NOT NULL,
  recorded_seq bigint GENERATED ALWAYS AS IDENTITY,
  request_id uuid NOT NULL,
  person_id uuid NOT NULL,
  value text NOT NULL CHECK (value IN ('yes', 'no')),
  answered_by uuid NOT NULL,
  recorded_by uuid NOT NULL,
  source text NOT NULL CHECK (source IN ('web', 'sms', 'phoned', 'request_edit')),
  received_at timestamptz NOT NULL,
  command_id uuid NOT NULL,
  PRIMARY KEY (tenant_id, answer_id),
  FOREIGN KEY (tenant_id, request_id, person_id) REFERENCES request_person (tenant_id, request_id, person_id),
  FOREIGN KEY (tenant_id, answered_by) REFERENCES membership (tenant_id, person_id),
  FOREIGN KEY (tenant_id, recorded_by) REFERENCES membership (tenant_id, person_id)
);

CREATE UNIQUE INDEX request_rider_leg_one_active
  ON request_rider_leg (tenant_id, occurrence_id, person_id, leg)
  WHERE active;

ALTER TABLE pickup_snapshot ENABLE ROW LEVEL SECURITY;

ALTER TABLE pickup_snapshot FORCE ROW LEVEL SECURITY;

CREATE POLICY pickup_snapshot_isolation ON pickup_snapshot
  USING (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid);

ALTER TABLE ride_request ENABLE ROW LEVEL SECURITY;

ALTER TABLE ride_request FORCE ROW LEVEL SECURITY;

CREATE POLICY ride_request_isolation ON ride_request
  USING (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid);

ALTER TABLE request_person ENABLE ROW LEVEL SECURITY;

ALTER TABLE request_person FORCE ROW LEVEL SECURITY;

CREATE POLICY request_person_isolation ON request_person
  USING (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid);

ALTER TABLE request_leg ENABLE ROW LEVEL SECURITY;

ALTER TABLE request_leg FORCE ROW LEVEL SECURITY;

CREATE POLICY request_leg_isolation ON request_leg
  USING (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid);

ALTER TABLE request_rider_leg ENABLE ROW LEVEL SECURITY;

ALTER TABLE request_rider_leg FORCE ROW LEVEL SECURITY;

CREATE POLICY request_rider_leg_isolation ON request_rider_leg
  USING (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid);

ALTER TABLE request_answer ENABLE ROW LEVEL SECURITY;

ALTER TABLE request_answer FORCE ROW LEVEL SECURITY;

CREATE POLICY request_answer_isolation ON request_answer
  USING (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid);

GRANT SELECT, INSERT ON pickup_snapshot, request_person, request_answer TO seats_app;
GRANT SELECT, INSERT, UPDATE ON ride_request, request_leg, request_rider_leg TO seats_app;
