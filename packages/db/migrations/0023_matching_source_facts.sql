-- Additive source storage. No acceptance, fixture, default, role or backfill.
-- Edition labels are DATA, never canonical purpose or provider authority.
-- Privileged provisioning is outside the member/worker pool and uses the existing
-- authority -> occurrence -> input -> sorted physical-resource protocol.
CREATE TABLE public.matching_source_revision (
 tenant_id uuid NOT NULL,
 source_ref text NOT NULL CHECK (btrim(source_ref)<>''),
 revision bigint NOT NULL CHECK (revision>0),
 occurrence_id uuid NOT NULL,
 occurrence_revision integer NOT NULL CHECK (occurrence_revision>=1),
 source_input_version integer NOT NULL CHECK (source_input_version>=1),
 qualification text NOT NULL CHECK (qualification IN ('synthetic-fixture','accepted-configuration')),
 provenance_kind text NOT NULL CHECK (provenance_kind IN ('synthetic_fixture','accepted_configuration')),
 provenance_ref text NOT NULL CHECK (btrim(provenance_ref)<>''),
 packet_digest text NOT NULL CHECK (packet_digest ~ '^[0-9a-f]{64}$'),
 operation_authority_ref text NOT NULL CHECK (btrim(operation_authority_ref)<>''),
 accepted_by uuid NOT NULL REFERENCES public.identity_user(id),
 accepted_at timestamptz NOT NULL CHECK (isfinite(accepted_at)),
 acceptance_authority_ref text NOT NULL CHECK (btrim(acceptance_authority_ref)<>''),
 effective_from timestamptz NOT NULL CHECK (isfinite(effective_from)),
 effective_to timestamptz NOT NULL CHECK (isfinite(effective_to)),
 PRIMARY KEY (tenant_id,source_ref,revision),
 UNIQUE (tenant_id,source_ref,revision,packet_digest),
 UNIQUE (tenant_id,source_ref,revision,packet_digest,occurrence_id),
 UNIQUE (tenant_id,source_ref,revision,qualification,occurrence_id,source_input_version,effective_from,effective_to),
 FOREIGN KEY (tenant_id,occurrence_id) REFERENCES public.occurrence(tenant_id,occurrence_id),
 CHECK ((qualification='synthetic-fixture')=(provenance_kind='synthetic_fixture')),
 CHECK (accepted_at<=effective_from AND effective_from<effective_to),
 CHECK (date_trunc('milliseconds',accepted_at)=accepted_at
   AND date_trunc('milliseconds',effective_from)=effective_from AND date_trunc('milliseconds',effective_to)=effective_to)
);

-- The booked subject is the original requester, not a current profile address.
ALTER TABLE public.pickup_snapshot ADD CONSTRAINT matching_booked_subject_identity
 UNIQUE (tenant_id,snapshot_id,person_id);

CREATE TABLE public.matching_request_operation_fact (
 tenant_id uuid NOT NULL,
 request_id uuid NOT NULL,
 request_version integer NOT NULL CHECK (request_version>=1),
 occurrence_id uuid NOT NULL,
 pickup_snapshot_id uuid NOT NULL,
 subject_person_id uuid NOT NULL,
 revision bigint NOT NULL CHECK (revision>0),
 source_ref text NOT NULL,
 qualification text NOT NULL,
 source_input_version integer NOT NULL CHECK (source_input_version>=1),
 effective_from timestamptz NOT NULL,
 effective_to timestamptz NOT NULL,
 -- No DEFAULT: unknown is an absent fact, never speaker=false.
 speaker_flag boolean NOT NULL,
 -- NULL means no standing-review fact. It never confirms a standing request.
 standing_review_valid_until timestamptz,
 revoked_at timestamptz,
 PRIMARY KEY (tenant_id,request_id,request_version,revision),
 FOREIGN KEY (tenant_id,request_id,request_version,occurrence_id,pickup_snapshot_id)
   REFERENCES public.dispatch_request_revision(tenant_id,request_id,request_version,occurrence_id,pickup_snapshot_id),
 FOREIGN KEY (tenant_id,pickup_snapshot_id,subject_person_id)
   REFERENCES public.pickup_snapshot(tenant_id,snapshot_id,person_id),
 FOREIGN KEY (tenant_id,subject_person_id) REFERENCES public.people_profile(tenant_id,person_id),
 FOREIGN KEY (tenant_id,source_ref,revision,qualification,occurrence_id,source_input_version,effective_from,effective_to)
   REFERENCES public.matching_source_revision(tenant_id,source_ref,revision,qualification,occurrence_id,source_input_version,effective_from,effective_to),
 CHECK (standing_review_valid_until IS NULL OR
   (isfinite(standing_review_valid_until) AND effective_from<standing_review_valid_until AND standing_review_valid_until<=effective_to)),
 CHECK (revoked_at IS NULL OR (isfinite(revoked_at) AND effective_from<=revoked_at))
);
CREATE UNIQUE INDEX matching_one_current_request_operation
 ON public.matching_request_operation_fact(tenant_id,request_id,request_version) WHERE revoked_at IS NULL;

CREATE TABLE public.matching_pickup_place_fact (
 tenant_id uuid NOT NULL,
 pickup_snapshot_id uuid NOT NULL,
 subject_person_id uuid NOT NULL,
 request_id uuid NOT NULL,
 request_version integer NOT NULL CHECK (request_version>=1),
 occurrence_id uuid NOT NULL,
 revision bigint NOT NULL CHECK (revision>0),
 source_ref text NOT NULL,
 qualification text NOT NULL,
 source_input_version integer NOT NULL CHECK (source_input_version>=1),
 snapshot_digest text NOT NULL CHECK (snapshot_digest ~ '^[0-9a-f]{64}$'),
 place_id text NOT NULL CHECK (btrim(place_id)<>''),
 place_revision integer NOT NULL CHECK (place_revision>=0),
 precision text NOT NULL CHECK (precision IN ('exact','approximate')),
 confirmed_at timestamptz NOT NULL CHECK (isfinite(confirmed_at)),
 provider_result jsonb NOT NULL CHECK ((jsonb_typeof(provider_result)='object'
   AND provider_result->>'schema'='seats.booked-pickup-place.v1'
   AND jsonb_typeof(provider_result->'geocode')='object'
   AND btrim(provider_result->>'selectedCandidateId')<>'') IS TRUE),
 effective_from timestamptz NOT NULL,
 effective_to timestamptz NOT NULL,
 revoked_at timestamptz,
 PRIMARY KEY (tenant_id,pickup_snapshot_id,revision),
 FOREIGN KEY (tenant_id,request_id,request_version,occurrence_id,pickup_snapshot_id)
   REFERENCES public.dispatch_request_revision(tenant_id,request_id,request_version,occurrence_id,pickup_snapshot_id),
 FOREIGN KEY (tenant_id,pickup_snapshot_id,subject_person_id)
   REFERENCES public.pickup_snapshot(tenant_id,snapshot_id,person_id),
 FOREIGN KEY (tenant_id,subject_person_id) REFERENCES public.people_profile(tenant_id,person_id),
 FOREIGN KEY (tenant_id,source_ref,revision,qualification,occurrence_id,source_input_version,effective_from,effective_to)
   REFERENCES public.matching_source_revision(tenant_id,source_ref,revision,qualification,occurrence_id,source_input_version,effective_from,effective_to),
 CHECK (confirmed_at<effective_to),
 CHECK (revoked_at IS NULL OR (isfinite(revoked_at) AND effective_from<=revoked_at))
);
CREATE UNIQUE INDEX matching_one_current_booked_place
 ON public.matching_pickup_place_fact(tenant_id,pickup_snapshot_id) WHERE revoked_at IS NULL;

-- Legacy SQL13 facts remain honestly unbound. Only new source23 provisioning
-- links them to the exact accepted source packet; old bytes are untouched.
ALTER TABLE public.supply_fixture_timing_fact
 ADD COLUMN matching_source_ref text,
 ADD COLUMN matching_source_revision bigint,
 ADD COLUMN matching_packet_digest text,
 ADD CONSTRAINT supply_timing_matching_packet_tuple CHECK
   (num_nonnulls(matching_source_ref,matching_source_revision,matching_packet_digest) IN (0,3)
    AND (matching_source_revision IS NULL OR matching_source_revision=source_revision)),
 ADD CONSTRAINT supply_timing_matching_packet FOREIGN KEY
   (tenant_id,matching_source_ref,matching_source_revision,matching_packet_digest,occurrence_id)
   REFERENCES public.matching_source_revision(tenant_id,source_ref,revision,packet_digest,occurrence_id);

-- Immutable source editions/fact payloads. Revocation may only add an instant;
-- replacement inserts a strictly newer edition and retains historical bytes.
CREATE FUNCTION public.seats_matching_fact_immutable() RETURNS trigger
 LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $body$
DECLARE last_revision bigint;
BEGIN
 PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('seats-current-authority-v1',0));
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'matching source history is immutable' USING ERRCODE='23514'; END IF;
 IF TG_OP='UPDATE' THEN
   IF TG_TABLE_NAME='matching_source_revision' THEN
     RAISE EXCEPTION 'matching source history is immutable' USING ERRCODE='23514';
   END IF;
   IF (to_jsonb(NEW)-'revoked_at') IS DISTINCT FROM (to_jsonb(OLD)-'revoked_at')
     OR OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL THEN
     RAISE EXCEPTION 'matching source history is immutable' USING ERRCODE='23514';
   END IF;
   RETURN NEW;
 END IF;
 IF TG_TABLE_NAME='matching_source_revision' THEN
   SELECT max(revision) INTO last_revision FROM public.matching_source_revision
    WHERE tenant_id=NEW.tenant_id AND source_ref=NEW.source_ref;
 ELSIF TG_TABLE_NAME='matching_request_operation_fact' THEN
   SELECT max(revision) INTO last_revision FROM public.matching_request_operation_fact
    WHERE tenant_id=NEW.tenant_id AND request_id=NEW.request_id AND request_version=NEW.request_version;
 ELSE
   SELECT max(revision) INTO last_revision FROM public.matching_pickup_place_fact
    WHERE tenant_id=NEW.tenant_id AND pickup_snapshot_id=NEW.pickup_snapshot_id;
 END IF;
 IF last_revision IS NOT NULL AND NEW.revision<=last_revision THEN
   RAISE EXCEPTION 'matching source revision must advance' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END;
$body$;
REVOKE ALL ON FUNCTION public.seats_matching_fact_immutable() FROM PUBLIC,seats_app,seats_worker;

DO $body$ DECLARE table_name text; BEGIN
 FOREACH table_name IN ARRAY ARRAY['matching_source_revision','matching_request_operation_fact','matching_pickup_place_fact'] LOOP
  EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY',table_name);
  EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY',table_name);
  EXECUTE format('CREATE POLICY %I ON public.%I FOR SELECT TO seats_app USING (tenant_id=NULLIF(current_setting(''seats.tenant_id'',true),'''')::uuid)',table_name||'_tenant_read',table_name);
  EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC,seats_app,seats_worker',table_name);
  EXECUTE format('GRANT SELECT ON public.%I TO seats_app',table_name);
  EXECUTE format('CREATE TRIGGER %I BEFORE INSERT OR UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.seats_matching_fact_immutable()',table_name||'_immutable',table_name);
 END LOOP;
END;
$body$;
-- No member/worker write privilege, SECURITY DEFINER, RLS bypass or live source.
