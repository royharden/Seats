-- RD-3 (Pair 3, range 0050-0059): promoted verbatim from packages/domain/dispatch/sql/proposed-first-sunday-coverage.sql on 21 Nov 2026.
-- Coverage record read by apps/api/src/dispatch/first-sunday-coverage.ts. 0051 must follow before any writer is admitted (the runner applies both before the API starts).
-- NOT YET APPLIED TO ANY DATABASE: promoted source-side only, no PostgreSQL run.
-- Review-only SQL for the isolated synthetic publication target. INT owns any
-- numbered migration and provisioning. This draft creates no fixture or authority.
CREATE TABLE public.dispatch_first_sunday_coverage (
  tenant_id uuid NOT NULL,
  occurrence_id uuid NOT NULL,
  input_version integer NOT NULL CHECK (input_version >= 1),
  coverage_id uuid NOT NULL,
  fixture_ref text NOT NULL CHECK (btrim(fixture_ref) <> ''),
  authority_ref text NOT NULL CHECK (btrim(authority_ref) <> ''),
  source_revision integer NOT NULL CHECK (source_revision >= 1),
  graph_source_ref text NOT NULL CHECK (btrim(graph_source_ref) <> ''),
  graph_revision bigint NOT NULL CHECK (graph_revision >= 1),
  request_id uuid NOT NULL,
  offer_id uuid NOT NULL,
  rider_id uuid NOT NULL,
  driver_id uuid NOT NULL CHECK (rider_id <> driver_id),
  contact_decision text NOT NULL CHECK (contact_decision IN ('direct','withheld')),
  contact_id uuid,
  effective_from timestamptz NOT NULL,
  effective_until timestamptz NOT NULL,
  revoked_at timestamptz,
  PRIMARY KEY (tenant_id, occurrence_id, coverage_id),
  FOREIGN KEY (tenant_id, occurrence_id) REFERENCES public.occurrence(tenant_id, occurrence_id),
  FOREIGN KEY (tenant_id, request_id) REFERENCES public.ride_request(tenant_id, request_id),
  FOREIGN KEY (tenant_id, offer_id) REFERENCES public.supply_offer(tenant_id, offer_id),
  FOREIGN KEY (tenant_id, rider_id) REFERENCES public.people_profile(tenant_id, person_id),
  FOREIGN KEY (tenant_id, driver_id) REFERENCES public.people_profile(tenant_id, person_id),
  FOREIGN KEY (tenant_id, contact_id) REFERENCES public.contact_point(tenant_id, contact_id),
  CHECK ((contact_decision='direct') = (contact_id IS NOT NULL)),
  CHECK (isfinite(effective_from) AND isfinite(effective_until) AND effective_from<effective_until)
);
ALTER TABLE public.dispatch_first_sunday_coverage ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.dispatch_first_sunday_coverage FORCE ROW LEVEL SECURITY;
CREATE POLICY first_sunday_coverage_read ON public.dispatch_first_sunday_coverage FOR SELECT TO seats_app
  USING (tenant_id = nullif(current_setting('seats.tenant_id',true),'')::uuid);
REVOKE ALL ON public.dispatch_first_sunday_coverage FROM PUBLIC;
GRANT SELECT ON public.dispatch_first_sunday_coverage TO seats_app;

-- Apply proposed-first-sunday-graph.sql in the same migration transaction before admitting any writer.
