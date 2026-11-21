-- 0006 matching calendar core: partial promotion for stored-reader fixtures only.
-- Exact two-table DDL from proposed-calendar.sql SHA256
-- 5606918367e33ab00074d8283ef31925ee98b29f7865f6c1d28d0421b5c40c04.
-- No calendar history/commands are promoted here: event_series_revision and
-- occurrence_revision need a later owned migration before full calendar workflows.
-- Source defaults/working authority qualifiers remain; no policy settings or
-- integer input_version-to-MatchInput string mapping is selected by this migration.


CREATE TABLE event_series (
  tenant_id uuid NOT NULL REFERENCES tenant (tenant_id),
  series_id uuid NOT NULL,
  label text NOT NULL,
  start_local time NOT NULL,
  duration_minutes integer NOT NULL CHECK (duration_minutes > 0),
  venue text NOT NULL,
  effective_from date NOT NULL,
  version integer NOT NULL CHECK (version >= 1),
  PRIMARY KEY (tenant_id, series_id)
);

CREATE TABLE occurrence (
  tenant_id uuid NOT NULL,
  occurrence_id uuid NOT NULL,
  series_id uuid NOT NULL,
  local_date date NOT NULL CHECK (extract(isodow FROM local_date) = 7),
  start_local time NOT NULL,
  venue text NOT NULL,
  status text NOT NULL CHECK (status IN ('scheduled', 'cancelled', 'no_meeting')),
  revision integer NOT NULL CHECK (revision >= 1),
  -- Contract 01: every feasibility-affecting change (request party/legs/pickup, confirmed demand,
  -- supply, event/policy/config) advances input_version and revokes dependent proposals; day-of
  -- progress events advance progress_version. Each advance is conditional on the version read
  -- under the occurrence lock (INT2 ruling decisions.T2-004 item 3).
  input_version integer NOT NULL DEFAULT 0 CHECK (input_version >= 0),
  progress_version integer NOT NULL DEFAULT 0 CHECK (progress_version >= 0),
  -- Set when a cancelled Sunday is restored (BL-026 G2): answers and request confirmations
  -- received before it no longer count, so no earlier YES revives.
  fresh_answers_from timestamptz,
  PRIMARY KEY (tenant_id, occurrence_id),
  UNIQUE (tenant_id, series_id, local_date),
  FOREIGN KEY (tenant_id, series_id) REFERENCES event_series (tenant_id, series_id)
);

ALTER TABLE event_series ENABLE ROW LEVEL SECURITY;

ALTER TABLE event_series FORCE ROW LEVEL SECURITY;

ALTER TABLE occurrence ENABLE ROW LEVEL SECURITY;

ALTER TABLE occurrence FORCE ROW LEVEL SECURITY;

CREATE POLICY event_series_isolation ON event_series
  USING (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid);

CREATE POLICY occurrence_isolation ON occurrence
  USING (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE ON event_series, occurrence TO seats_app;

