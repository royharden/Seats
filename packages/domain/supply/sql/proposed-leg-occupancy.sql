-- D50 proposal: Foundation alone numbers/applies this reviewed additive delta.
-- No legacy backfill: missing declaration never becomes an empty vehicle.
ALTER TABLE supply_offer_leg ADD COLUMN occupancy_declared_at timestamptz;
ALTER TABLE supply_offer_leg ADD COLUMN occupancy_declared_by uuid;
ALTER TABLE supply_offer_leg ADD COLUMN occupancy_declared_count integer;
ALTER TABLE supply_offer_leg ADD CONSTRAINT supply_offer_leg_occupancy_declaration CHECK (
  (occupancy_declared_at IS NULL AND occupancy_declared_by IS NULL AND occupancy_declared_count IS NULL)
  OR (occupancy_declared_at IS NOT NULL AND occupancy_declared_by IS NOT NULL
    AND occupancy_declared_count IS NOT NULL AND occupancy_declared_count >= 0)
);
ALTER TABLE supply_offer_leg ADD CONSTRAINT supply_offer_leg_occupancy_actor
  FOREIGN KEY (tenant_id,occupancy_declared_by) REFERENCES membership (tenant_id,person_id);
CREATE TABLE supply_offer_leg_ride_along (
  tenant_id uuid NOT NULL,
  offer_id uuid NOT NULL,
  leg text NOT NULL CHECK (leg IN ('outbound','return')),
  position integer NOT NULL CHECK (position>=1),
  person_id uuid NOT NULL,
  PRIMARY KEY (tenant_id,offer_id,leg,position),
  UNIQUE (tenant_id,offer_id,leg,person_id),
  FOREIGN KEY (tenant_id,offer_id,leg) REFERENCES supply_offer_leg (tenant_id,offer_id,leg),
  FOREIGN KEY (tenant_id,person_id) REFERENCES membership (tenant_id,person_id)
);
ALTER TABLE supply_offer_leg_ride_along ENABLE ROW LEVEL SECURITY;
ALTER TABLE supply_offer_leg_ride_along FORCE ROW LEVEL SECURITY;
CREATE POLICY supply_offer_leg_ride_along_isolation ON supply_offer_leg_ride_along TO seats_app
  USING (tenant_id=NULLIF(current_setting('seats.tenant_id',true),'')::uuid)
  WITH CHECK (tenant_id=NULLIF(current_setting('seats.tenant_id',true),'')::uuid);
GRANT SELECT,INSERT ON supply_offer_leg_ride_along TO seats_app;
