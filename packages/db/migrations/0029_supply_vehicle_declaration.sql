-- Allow a signed-in ward member to declare their own physical vehicle.
-- The API sets actor/ward context after its current-purpose check and creates
-- the ward link in the same transaction. The database allocates the identity.
ALTER TABLE supply_physical_vehicle
  ALTER COLUMN vehicle_id SET DEFAULT pg_catalog.gen_random_uuid();

CREATE POLICY supply_physical_vehicle_own_insert ON supply_physical_vehicle
  FOR INSERT TO seats_app
  WITH CHECK (
    owner_person_id = NULLIF(current_setting('seats.actor_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM membership m
      WHERE m.person_id = supply_physical_vehicle.owner_person_id
        AND 'member' = ANY(m.capabilities)
        AND m.tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid
    )
  );

GRANT INSERT (owner_person_id, seat_count, restraint_positions, created_at, updated_at)
  ON supply_physical_vehicle TO seats_app;
