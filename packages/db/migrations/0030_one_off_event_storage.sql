-- Add schedule and revision storage after the occurrence-kind changes in 0010.
-- Application commands retain current-purpose and same-transaction audience checks.
CREATE TABLE one_off_event (
  tenant_id uuid NOT NULL, occurrence_id uuid NOT NULL,
  kind text NOT NULL DEFAULT 'one_off' CHECK(kind='one_off'),
  timezone text NOT NULL CHECK (timezone <> ''),
  starts_at timestamptz NOT NULL, ends_at timestamptz NOT NULL,
  destination_place_id text NOT NULL CHECK (destination_place_id <> ''),
  destination_revision integer NOT NULL CHECK (destination_revision >= 1),
  draft jsonb NOT NULL CHECK(jsonb_typeof(draft)='object'), preview_digest text NOT NULL CHECK(preview_digest ~ '^[a-f0-9]{64}$'),
  request_opens_at timestamptz NOT NULL, confirmation_closes_at timestamptz NOT NULL,
  publish_at timestamptz NOT NULL, request_closes_at timestamptz NOT NULL,
  insertion_opens_at timestamptz, insertion_closes_at timestamptz,
  driver_offer_opens_at timestamptz NOT NULL, driver_offer_closes_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id,occurrence_id),
  FOREIGN KEY (tenant_id,occurrence_id,kind) REFERENCES occurrence(tenant_id,occurrence_id,kind),
  CHECK (starts_at < ends_at),
  CHECK (request_opens_at <= confirmation_closes_at AND confirmation_closes_at <= publish_at
    AND publish_at <= request_closes_at AND request_closes_at < starts_at),
  CHECK ((insertion_opens_at IS NULL)=(insertion_closes_at IS NULL)),
  CHECK (insertion_opens_at IS NULL OR (insertion_opens_at<insertion_closes_at AND insertion_closes_at<starts_at)),
  CHECK (driver_offer_opens_at<driver_offer_closes_at AND driver_offer_closes_at<=publish_at)
);
CREATE TABLE one_off_event_revision (
  tenant_id uuid NOT NULL, occurrence_id uuid NOT NULL, revision integer NOT NULL CHECK(revision>=1),
  draft jsonb NOT NULL, preview_digest text NOT NULL, status text NOT NULL CHECK(status IN ('scheduled','cancelled')),
  recorded_by uuid NOT NULL, recorded_at timestamptz NOT NULL,
  PRIMARY KEY(tenant_id,occurrence_id,revision),
  FOREIGN KEY(tenant_id,occurrence_id) REFERENCES one_off_event(tenant_id,occurrence_id),
  FOREIGN KEY(tenant_id,recorded_by) REFERENCES membership(tenant_id,person_id)
);
ALTER TABLE one_off_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE one_off_event FORCE ROW LEVEL SECURITY;
CREATE POLICY one_off_event_isolation ON one_off_event USING(tenant_id=NULLIF(current_setting('seats.tenant_id',true),'')::uuid)
  WITH CHECK(tenant_id=NULLIF(current_setting('seats.tenant_id',true),'')::uuid);
ALTER TABLE one_off_event_revision ENABLE ROW LEVEL SECURITY;
ALTER TABLE one_off_event_revision FORCE ROW LEVEL SECURITY;
CREATE POLICY one_off_event_revision_isolation ON one_off_event_revision USING(tenant_id=NULLIF(current_setting('seats.tenant_id',true),'')::uuid)
  WITH CHECK(tenant_id=NULLIF(current_setting('seats.tenant_id',true),'')::uuid);
GRANT SELECT,INSERT,UPDATE ON one_off_event TO seats_app;
GRANT SELECT,INSERT ON one_off_event_revision TO seats_app;
-- Scheduler/matcher/publication integration MUST branch on occurrence.kind;
-- one_off never materializes recurring Sundays or queues the Friday/Saturday ladder.
-- Actual IANA/civil roundtrip and current future deadlines are checked by commands;
-- no provider/route feasibility or current authority is asserted by this DDL.

-- T5 atomic composition uses canonical D29 occurrence_member_grant only.
-- No competing event audience table. ROOT must compose its reviewed schema.
-- Event command requires current-purpose canonical mutex BEFORE command/occurrence
-- row locks, then canonical revoke/grant in same Tx as revision/input/history/
-- outbox/receipt. Any partial audience or final authority failure throws outer
-- rollback; no successful event may retain incomplete audience effects.
-- Required ROOT invalidation adapter supersedes old-revision proposals/notice
-- intents under adopted D32/D33 schema in this SAME transaction. Schema adoption,
-- actual-login RLS/mutator contention and rollback durability are NOT RUN here.
