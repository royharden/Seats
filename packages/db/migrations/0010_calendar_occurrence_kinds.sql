-- ROOT T5: physical occurrence-kind support for current audience/auth readers.
-- Exact kind/date/FK prefix from reviewed event source; no timing/default audience
-- adoption and no one_off_event schedule tables in this numbered candidate.
ALTER TABLE event_series ADD COLUMN kind text NOT NULL DEFAULT 'sunday'
  CHECK (kind IN ('sunday','one_off'));
ALTER TABLE occurrence ADD COLUMN kind text NOT NULL DEFAULT 'sunday'
  CHECK (kind IN ('sunday','one_off'));
ALTER TABLE occurrence DROP CONSTRAINT occurrence_local_date_check;
ALTER TABLE occurrence ADD CONSTRAINT occurrence_kind_date_check
  CHECK (kind = 'one_off' OR extract(isodow FROM local_date) = 7);
ALTER TABLE event_series ADD CONSTRAINT event_series_kind_key UNIQUE(tenant_id,series_id,kind);
ALTER TABLE occurrence ADD CONSTRAINT occurrence_series_kind_fk FOREIGN KEY(tenant_id,series_id,kind)
  REFERENCES event_series(tenant_id,series_id,kind);
ALTER TABLE occurrence ADD CONSTRAINT occurrence_kind_key UNIQUE(tenant_id,occurrence_id,kind);

