-- RD-3 (Pair 3, range 0050-0059): promoted verbatim from packages/domain/supply/sql/proposed-supplement-facts.sql on 21 Nov 2026.
-- Driver/offer-leg/vehicle supplement facts read by packages/domain/supply/src/stored-supplement.ts during publication.
-- NOT YET APPLIED TO ANY DATABASE: promoted source-side only, no PostgreSQL run.
-- D50 proposed source contract only. D45 owns canonical names/numbering, writers,
-- purpose/RPC, mutation mutex + affected input/source revisions and actual seed.
-- Reuse D48 matching_person_travel_fact; DO NOT create a second person-travel home.
-- Metadata/source-class strings are provenance, never permission/allow flags.
-- NULL = unknown; explicit zero/false/[] need an actual qualified source row.
CREATE TABLE matching_driver_occurrence_supply_fact (
 tenant_id uuid NOT NULL,
 occurrence_id uuid NOT NULL,
 driver_person_id uuid NOT NULL,
 revision bigint NOT NULL CHECK(revision>0),
 source_ref text NOT NULL CHECK(btrim(source_ref)<>''),
 qualification text NOT NULL CHECK(qualification IN('synthetic-fixture','accepted-configuration')),
 history_revision text NOT NULL CHECK(btrim(history_revision)<>''),
 occurrence_revision integer NOT NULL CHECK(occurrence_revision>=1),
 profile_revision integer NOT NULL CHECK(profile_revision>=1),
 household_revision integer NOT NULL CHECK(household_revision>=0),
 setup_updated_at timestamptz NOT NULL,
 resting boolean,
 served_workload integer CHECK(served_workload>=0),
 standing_leg_ids text[],
 two_cars_opt_in boolean,
 recorded_at timestamptz NOT NULL,
 effective_from timestamptz NOT NULL,
 effective_to timestamptz NOT NULL,
 revoked_at timestamptz,
 PRIMARY KEY(tenant_id,occurrence_id,driver_person_id,revision),
 FOREIGN KEY(tenant_id,occurrence_id) REFERENCES occurrence(tenant_id,occurrence_id),
 FOREIGN KEY(tenant_id,driver_person_id) REFERENCES membership(tenant_id,person_id),
 CHECK(isfinite(recorded_at) AND isfinite(effective_from) AND isfinite(effective_to) AND effective_from<effective_to),
 CHECK(revoked_at IS NULL OR isfinite(revoked_at)),
 EXCLUDE USING gist(tenant_id WITH =,occurrence_id WITH =,driver_person_id WITH =,tstzrange(effective_from,effective_to,'[)') WITH &&) WHERE(revoked_at IS NULL)
);
-- ONE physical vehicle home, not a copied per-ward equipment declaration.
CREATE TABLE matching_vehicle_equipment_fact (
 vehicle_id uuid NOT NULL REFERENCES supply_physical_vehicle(vehicle_id),
 physical_revision integer NOT NULL CHECK(physical_revision>=1),
 revision bigint NOT NULL CHECK(revision>0),
 source_ref text NOT NULL CHECK(btrim(source_ref)<>''),
 qualification text NOT NULL CHECK(qualification IN('synthetic-fixture','accepted-configuration')),
 restraint_positions jsonb CHECK(restraint_positions IS NULL OR jsonb_typeof(restraint_positions)='array'),
 supported_needs jsonb CHECK(supported_needs IS NULL OR jsonb_typeof(supported_needs)='array'),
 recorded_at timestamptz NOT NULL,
 effective_from timestamptz NOT NULL,
 effective_to timestamptz NOT NULL,
 revoked_at timestamptz,
 CHECK(isfinite(recorded_at) AND isfinite(effective_from) AND isfinite(effective_to) AND effective_from<effective_to),
 CHECK(revoked_at IS NULL OR isfinite(revoked_at)),
 PRIMARY KEY(vehicle_id,revision),
 EXCLUDE USING gist(vehicle_id WITH =,tstzrange(effective_from,effective_to,'[)') WITH &&) WHERE(revoked_at IS NULL)
);
CREATE TABLE matching_offer_leg_inventory_fact (
 tenant_id uuid NOT NULL,
 offer_id uuid NOT NULL,
 leg text NOT NULL CHECK(leg IN('outbound','return')),
 vehicle_revision integer NOT NULL CHECK(vehicle_revision>=1),
 offer_answered_at timestamptz NOT NULL,
 revision bigint NOT NULL CHECK(revision>0),
 source_ref text NOT NULL CHECK(btrim(source_ref)<>''),
 qualification text NOT NULL CHECK(qualification IN('synthetic-fixture','accepted-configuration')),
 provided_restraints jsonb CHECK(provided_restraints IS NULL OR jsonb_typeof(provided_restraints)='array'),
 recorded_at timestamptz NOT NULL,
 effective_from timestamptz NOT NULL,
 effective_to timestamptz NOT NULL,
 revoked_at timestamptz,
 PRIMARY KEY(tenant_id,offer_id,leg,revision),
 FOREIGN KEY(tenant_id,offer_id,leg) REFERENCES supply_offer_leg(tenant_id,offer_id,leg),
 CHECK(isfinite(recorded_at) AND isfinite(effective_from) AND isfinite(effective_to) AND effective_from<effective_to),
 CHECK(revoked_at IS NULL OR isfinite(revoked_at)),
 EXCLUDE USING gist(tenant_id WITH =,offer_id WITH =,leg WITH =,tstzrange(effective_from,effective_to,'[)') WITH &&) WHERE(revoked_at IS NULL)
);
ALTER TABLE matching_driver_occurrence_supply_fact ENABLE ROW LEVEL SECURITY;
ALTER TABLE matching_driver_occurrence_supply_fact FORCE ROW LEVEL SECURITY;
ALTER TABLE matching_vehicle_equipment_fact ENABLE ROW LEVEL SECURITY;
ALTER TABLE matching_vehicle_equipment_fact FORCE ROW LEVEL SECURITY;
ALTER TABLE matching_offer_leg_inventory_fact ENABLE ROW LEVEL SECURITY;
ALTER TABLE matching_offer_leg_inventory_fact FORCE ROW LEVEL SECURITY;
CREATE POLICY matching_driver_occurrence_supply_fact_read ON matching_driver_occurrence_supply_fact FOR SELECT TO seats_app
 USING(tenant_id=NULLIF(current_setting('seats.tenant_id',true),'')::uuid);
CREATE POLICY matching_offer_leg_inventory_fact_read ON matching_offer_leg_inventory_fact FOR SELECT TO seats_app
 USING(tenant_id=NULLIF(current_setting('seats.tenant_id',true),'')::uuid);
CREATE POLICY matching_vehicle_equipment_fact_read ON matching_vehicle_equipment_fact FOR SELECT TO seats_app
 USING(EXISTS(SELECT 1 FROM supply_physical_vehicle p WHERE p.vehicle_id=matching_vehicle_equipment_fact.vehicle_id
    AND p.owner_person_id=NULLIF(current_setting('seats.actor_id',true),'')::uuid)
   OR EXISTS(SELECT 1 FROM supply_vehicle v WHERE v.vehicle_id=matching_vehicle_equipment_fact.vehicle_id
    AND v.tenant_id=NULLIF(current_setting('seats.tenant_id',true),'')::uuid AND v.retired_at IS NULL));
GRANT SELECT ON matching_driver_occurrence_supply_fact,matching_vehicle_equipment_fact,matching_offer_leg_inventory_fact TO seats_app;
-- No app writes, history/rest calculation, defaults or stored limitsResolved flag.
-- Actual rest/workload/standing projection must use the accepted served/no-show/
-- streak/explicit opt-in definitions, with genuine source/history revision.
-- No production projection/writer completion is claimed by this proposal.
