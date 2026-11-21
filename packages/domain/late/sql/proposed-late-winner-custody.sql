-- Unnumbered supplement to proposed-late.sql for INT review.
-- The offer's leg must agree with the canonical assignment tuple on late_winner.
ALTER TABLE late_offer ADD UNIQUE (tenant_id, occurrence_id, request_id, direction, offer_id);
ALTER TABLE late_winner ADD FOREIGN KEY (tenant_id, occurrence_id, request_id, direction, offer_id)
  REFERENCES late_offer (tenant_id, occurrence_id, request_id, direction, offer_id);

-- The base proposal already enables and forces RLS. Intersect its tenant policy
-- with current driver custody on INSERT. This supplement issues no grants.
CREATE POLICY late_winner_driver_insert ON late_winner AS RESTRICTIVE FOR INSERT TO seats_app
WITH CHECK (
  tenant_id = nullif(current_setting('seats.tenant_id', true), '')::uuid
  AND EXISTS (
    SELECT 1 FROM dispatch_assignment_leg a
    JOIN dispatch_route r USING (tenant_id, route_id, occurrence_id, direction)
    JOIN late_offer l ON l.tenant_id=a.tenant_id AND l.occurrence_id=a.occurrence_id
      AND l.request_id=a.request_id AND l.direction=a.direction AND l.supply_offer_id=r.offer_id
    JOIN occurrence o ON o.tenant_id=a.tenant_id AND o.occurrence_id=a.occurrence_id
    JOIN dispatch_plan p ON p.tenant_id=r.tenant_id AND p.occurrence_id=r.occurrence_id AND p.plan_id=r.plan_id
    WHERE a.tenant_id=late_winner.tenant_id AND a.occurrence_id=late_winner.occurrence_id
      AND a.assignment_id=late_winner.assignment_id AND a.request_id=late_winner.request_id
      AND a.direction=late_winner.direction AND a.active AND l.offer_id=late_winner.offer_id
      AND r.driver_person_id=nullif(current_setting('seats.actor_id',true),'')::uuid
      AND p.plan_revision=o.publication_revision AND l.occurrence_revision=o.revision
      AND l.input_version=o.input_version AND l.status IN ('targeted','farm_out')
  )
);
