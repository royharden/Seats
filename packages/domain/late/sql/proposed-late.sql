-- D35 readiness-a2 proposal ONLY. INT4 owns migration allocation/application.
-- Requires reviewed D32 dispatch storage and D31 occurrence successor.
-- SQL NOTRUN; no second prompt/ingress ledger: D33 owns their canonical storage.
CREATE TABLE late_window (
  tenant_id uuid NOT NULL,
  occurrence_id uuid NOT NULL,
  occurrence_revision integer NOT NULL CHECK (occurrence_revision >= 1),
  event_kind text NOT NULL CHECK (event_kind IN ('sunday', 'one_off')),
  accepts_after timestamptz NOT NULL,
  accepts_before timestamptz NOT NULL,
  CHECK (accepts_before > accepts_after),
  PRIMARY KEY (tenant_id, occurrence_id),
  FOREIGN KEY (tenant_id, occurrence_id) REFERENCES occurrence (tenant_id, occurrence_id)
);
-- accepts_before is explicit and previewed per occurrence revision, never inferred
-- from a weekday or hardcoded Sunday time by the late repository.

CREATE TABLE late_offer (
  tenant_id uuid NOT NULL,
  offer_id uuid NOT NULL,
  occurrence_id uuid NOT NULL,
  occurrence_revision integer NOT NULL CHECK (occurrence_revision >= 1),
  request_id uuid NOT NULL,
  direction text NOT NULL CHECK (direction IN ('outbound', 'return')),
  supply_offer_id uuid NOT NULL,
  prompt_id uuid NOT NULL,
  prompt_revision integer NOT NULL CHECK (prompt_revision >= 1),
  version integer NOT NULL CHECK (version >= 1),
  input_version integer NOT NULL CHECK (input_version >= 0),
  progress_version integer NOT NULL CHECK (progress_version >= 0),
  status text NOT NULL CHECK (status IN ('queued','targeted','farm_out','accepted','lost','expired','revoked')),
  targeted_at timestamptz,
  wait_until timestamptz,
  pickup_window text NOT NULL CHECK (btrim(pickup_window) <> ''),
  PRIMARY KEY (tenant_id, offer_id),
  FOREIGN KEY (tenant_id, request_id, occurrence_id) REFERENCES ride_request (tenant_id, request_id, occurrence_id),
  FOREIGN KEY (tenant_id, request_id, direction) REFERENCES request_leg (tenant_id, request_id, leg),
  FOREIGN KEY (tenant_id, supply_offer_id, direction) REFERENCES supply_offer_leg (tenant_id, offer_id, leg),
  FOREIGN KEY (tenant_id, occurrence_id) REFERENCES occurrence (tenant_id, occurrence_id)
);
-- INT4 must add exact canonical D33 prompt FK once its shared table is adopted;
-- the repository also joins current tenant/driver/occurrence/prompt identity.

CREATE TABLE late_progress (
  tenant_id uuid NOT NULL,
  occurrence_id uuid NOT NULL,
  supply_offer_id uuid NOT NULL,
  progress_version integer NOT NULL CHECK (progress_version >= 0),
  knowledge text NOT NULL CHECK (knowledge IN ('known','unknown')),
  departed boolean NOT NULL,
  route_origin text NOT NULL CHECK (route_origin IN ('remaining','morning')),
  observed_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, occurrence_id, supply_offer_id),
  FOREIGN KEY (tenant_id, occurrence_id) REFERENCES occurrence (tenant_id, occurrence_id),
  FOREIGN KEY (tenant_id, supply_offer_id) REFERENCES supply_offer (tenant_id, offer_id)
);
-- This records attributed progress knowledge, not feasibility. Remaining actual
-- segment occupants/route/blocks/equipment/policy come from the same-Tx validator.

CREATE TABLE late_winner (
  tenant_id uuid NOT NULL,
  occurrence_id uuid NOT NULL,
  request_id uuid NOT NULL,
  direction text NOT NULL CHECK (direction IN ('outbound','return')),
  offer_id uuid NOT NULL,
  assignment_id uuid NOT NULL,
  command_id uuid NOT NULL,
  PRIMARY KEY (tenant_id, assignment_id),
  UNIQUE (tenant_id, offer_id),
  FOREIGN KEY (tenant_id, offer_id) REFERENCES late_offer (tenant_id, offer_id),
  FOREIGN KEY (tenant_id, assignment_id, occurrence_id, request_id, direction)
    REFERENCES dispatch_assignment_leg (tenant_id, assignment_id, occurrence_id, request_id, direction)
);
-- Link to canonical publication; never a parallel mutable assignment.
-- Canonical dispatch_one_active_request_leg owns active uniqueness. Historical
-- late winners remain after cancellation; a fresh legitimate offer may later win.

CREATE TABLE late_notice_hold (
  tenant_id uuid NOT NULL,
  outbox_id uuid NOT NULL,
  held_by_command uuid NOT NULL,
  reason text NOT NULL CHECK (reason IN ('superseded_assignment','cancelled_occurrence')),
  created_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, outbox_id),
  FOREIGN KEY (tenant_id, outbox_id) REFERENCES domain_outbox (tenant_id, outbox_id)
);
-- No dispatch_notice_assignment DDL is owned here. INT5 adopts the ONE reviewed
-- D32 rich relation (tenant_id,source_outbox_id,assignment_id,route_id,plan_id,
-- plan_revision). Earlier D35 outbox_id proposal is retained only in frozen
-- predecessor history and must not be installed. This file remains UNAPPLIED.
-- D33 must suppress these obsolete intents in its current-state dispatch query.
-- This is not a stop-all/consent flag or a promise to recall already sent SMS.

DO $$ DECLARE name text; BEGIN
  FOREACH name IN ARRAY ARRAY['late_window','late_offer','late_progress','late_winner','late_notice_hold'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', name);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', name);
    EXECUTE format('CREATE POLICY %I ON %I USING (tenant_id = nullif(current_setting(''seats.tenant_id'',true),'''')::uuid) WITH CHECK (tenant_id = nullif(current_setting(''seats.tenant_id'',true),'''')::uuid)', name || '_tenant', name);
    EXECUTE format('GRANT SELECT,INSERT ON %I TO seats_app', name);
  END LOOP;
END $$;
GRANT UPDATE (status) ON late_offer TO seats_app;
GRANT UPDATE (knowledge,departed,route_origin,observed_at,progress_version) ON late_progress TO seats_app;

-- Shared required views, owned/adopted by INT4/D33, NOT defined with fabricated
-- source here: seats_late_actionable_prompt(tenant_id,person_id,occurrence_id,
-- prompt_id,kind,offer_id,offer_version,input_version,progress_version,
-- occurrence_revision,actionable); must include ALL same-sender YES contexts.
-- seats_late_verified_ingress(inbound_id,tenant_id,person_id,received_at,
-- signature_verified,sender_binding_current,stop_precedence_allows_command,
-- prompt_id,prompt_revision,receiver_id,body_digest,contact_revision,occurrence_id,reply_kind).
-- Ingress is pre-command verified origin, never a circular accepted-history read.
-- D31 proposed SECURITY INVOKER function seats_late_occurrence_clock(uuid,uuid,
-- integer,timestamptz) compares a canonical server-read expected start after locks.
-- It projects canonical event storage, not another editable schedule/time table.
-- It and the shared dispatch schema remain ROOT-reviewed UNAPPLIED dependencies.
