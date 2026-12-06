-- P6: the ward outline shown on the leader's ward map. DISPLAY ONLY. No rule, policy, matching or
-- membership code may read this table: the outline never decides membership, eligibility or
-- placement (BL-030 G6). One optional row per ward, written only by the operator's import command
-- (infra/local/src/import-boundary.ts) on the owner connection; the application reads it for the
-- map endpoint and cannot change it. Stored as GeoJSON geometry in WGS84; no PostGIS.
CREATE TABLE public.ward_boundary (
  tenant_id uuid PRIMARY KEY REFERENCES public.tenant (tenant_id),
  outline jsonb NOT NULL CHECK (outline->>'type' IN ('Polygon', 'MultiPolygon') AND jsonb_typeof(outline->'coordinates') = 'array'),
  source_note text,
  imported_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE public.ward_boundary ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ward_boundary FORCE ROW LEVEL SECURITY;
CREATE POLICY ward_boundary_isolation ON public.ward_boundary
  USING (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid);
GRANT SELECT ON public.ward_boundary TO seats_app;
