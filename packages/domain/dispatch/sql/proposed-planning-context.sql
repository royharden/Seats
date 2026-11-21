-- D48/T6 proposed additive storage ONLY, NOT applied or numbered.
-- Foundation owns promotion after independent substantive review.
-- No acceptance record, operator identity, timing/consent default or fixture is
-- created here. App/worker cannot manufacture acceptance/configuration by write.
CREATE TABLE dispatch_policy_acceptance (
 tenant_id uuid NOT NULL REFERENCES tenant(tenant_id),
 policy_digest text NOT NULL CHECK (policy_digest ~ '^[0-9a-f]{64}$'),
 policy_content jsonb NOT NULL CHECK (jsonb_typeof(policy_content)='object'),
 accepted_by uuid NOT NULL REFERENCES identity_user(id),
 accepted_at timestamptz NOT NULL,
 acceptance_authority_ref text NOT NULL CHECK (btrim(acceptance_authority_ref)<>''),
 PRIMARY KEY(tenant_id,policy_digest)
);
CREATE TABLE dispatch_planning_context (
 tenant_id uuid NOT NULL,
 occurrence_id uuid NOT NULL,
 input_version integer NOT NULL CHECK(input_version>=0),
 config_revision text NOT NULL CHECK(btrim(config_revision)<>''),
 config_authority_ref text NOT NULL CHECK(btrim(config_authority_ref)<>''),
 policy_digest text NOT NULL,
 held boolean NOT NULL,
 -- one_off explicit previewed boundary only; Sunday derives accepted T-150.
 event_publish_before timestamptz,
 venue_place_id text NOT NULL CHECK(btrim(venue_place_id)<>''),
 venue_place_revision integer NOT NULL CHECK(venue_place_revision>=0),
 detour_threshold_minutes double precision NOT NULL CHECK(detour_threshold_minutes>0 AND detour_threshold_minutes<'Infinity'::float8),
 max_parties_per_route integer NOT NULL CHECK(max_parties_per_route>0),
 enumeration_budget integer NOT NULL CHECK(enumeration_budget>=0),
 compute_budget_ms double precision NOT NULL CHECK(compute_budget_ms>=0 AND compute_budget_ms<'Infinity'::float8),
 seed double precision NOT NULL CHECK(seed>'-Infinity'::float8 AND seed<'Infinity'::float8),
 matrix_profile text NOT NULL CHECK(btrim(matrix_profile)<>''),
 matrix_entries jsonb NOT NULL CHECK(jsonb_typeof(matrix_entries)='array'),
 matrix_provenance text NOT NULL CHECK(matrix_provenance IN('synthetic_external_estimate','provider_record')),
 PRIMARY KEY(tenant_id,occurrence_id),
 FOREIGN KEY(tenant_id,occurrence_id) REFERENCES occurrence(tenant_id,occurrence_id),
 FOREIGN KEY(tenant_id,policy_digest) REFERENCES dispatch_policy_acceptance(tenant_id,policy_digest)
);
-- These tables hold provisioned policy/config/matrix facts, never current
-- relationship/guardian/block/notified authority. Those stay canonical live ports.
-- Every provisioned update must hold occurrence/input guards, bump input_version,
-- and replace config_revision. Source-only schema provides no mutator bypass.
DO $$ DECLARE name text; BEGIN
 FOREACH name IN ARRAY ARRAY['dispatch_policy_acceptance','dispatch_planning_context'] LOOP
  EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',name);
  EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',name);
  EXECUTE format('CREATE POLICY %I ON %I USING (tenant_id=NULLIF(current_setting(''seats.tenant_id'',true),'''')::uuid)',name||'_isolation',name);
  EXECUTE format('GRANT SELECT ON %I TO seats_app',name);
 END LOOP;
END $$;
