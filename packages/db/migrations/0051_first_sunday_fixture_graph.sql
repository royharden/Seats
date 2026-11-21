-- RD-3 (Pair 3, range 0050-0059): promoted from packages/domain/dispatch/sql/proposed-first-sunday-graph.sql on 21 Nov 2026.
-- Fixture graph epoch, pair witness and dispatch_current_fixture_pair. Creates spouse_pair/person_block: RD-2 (0040+) must not create them too. RD-3 added ward scoping for people_profile/guardian_link guards (marked "RD-3 scoping").
-- NOT YET APPLIED TO ANY DATABASE: promoted source-side only, no PostgreSQL run.
-- Unnumbered companion to proposed-first-sunday-coverage.sql. Restricted synthetic target only.
-- Where the canonical spouse/block relations already exist, bind their recorded rows and
-- install the same constraints/triggers. Never create empty replacements for recorded state.
CREATE TABLE public.spouse_pair (
  tenant_id uuid NOT NULL, left_person_id uuid NOT NULL, right_person_id uuid NOT NULL,
  confirmed_at timestamptz NOT NULL CHECK (isfinite(confirmed_at)),
  source_ref text NOT NULL CHECK (btrim(source_ref) <> ''),
  PRIMARY KEY (tenant_id,left_person_id,right_person_id), CHECK (left_person_id < right_person_id),
  FOREIGN KEY (tenant_id,left_person_id) REFERENCES public.people_profile(tenant_id,person_id),
  FOREIGN KEY (tenant_id,right_person_id) REFERENCES public.people_profile(tenant_id,person_id)
);
CREATE TABLE public.person_block (
  tenant_id uuid NOT NULL REFERENCES public.tenant, block_id uuid NOT NULL,
  source_ref text NOT NULL CHECK (btrim(source_ref) <> ''), revoked_at timestamptz,
  PRIMARY KEY (tenant_id,block_id)
);
CREATE TABLE public.person_block_endpoint (
  tenant_id uuid NOT NULL, block_id uuid NOT NULL, side text NOT NULL CHECK (side IN ('left','right')),
  person_id uuid NOT NULL, PRIMARY KEY (tenant_id,block_id,person_id),
  FOREIGN KEY (tenant_id,block_id) REFERENCES public.person_block(tenant_id,block_id),
  FOREIGN KEY (tenant_id,person_id) REFERENCES public.people_profile(tenant_id,person_id)
);

-- One epoch per explicitly enrolled fixture tenant. No automatic enrollment.
CREATE TABLE public.dispatch_fixture_graph_epoch (
  tenant_id uuid PRIMARY KEY REFERENCES public.tenant, revision bigint NOT NULL CHECK (revision > 0)
);
CREATE TABLE public.dispatch_fixture_pair_witness (
  LIKE public.dispatch_first_sunday_coverage INCLUDING CONSTRAINTS,
  configuration_revision text NOT NULL CHECK (btrim(configuration_revision) <> ''),
  guardian_review_ref text NOT NULL CHECK (btrim(guardian_review_ref) <> ''),
  spouse_review_ref text NOT NULL CHECK (btrim(spouse_review_ref) <> ''),
  block_review_ref text NOT NULL CHECK (btrim(block_review_ref) <> ''),
  -- Complete, independently reconciled set for BOTH directions, sorted by ID.
  -- No defaults: an explicit empty set is required for an attested negative.
  guardian_ids uuid[] NOT NULL, spouses boolean NOT NULL, block_ids uuid[] NOT NULL,
  PRIMARY KEY (tenant_id,occurrence_id,coverage_id),
  FOREIGN KEY (tenant_id) REFERENCES public.dispatch_fixture_graph_epoch
);

-- All writers take the publication authority mutex before any row locks, then
-- occurrence/input locks if needed, then the ward graph lock. Direct DML also
-- goes through the statement trigger, before the executor locks target tuples.
-- Fail fast if an earlier operation in this transaction already holds rows.
-- On 55P03 roll back the WHOLE transaction before retrying in canonical order.
-- RD-3 scoping (not in the proposed draft): people_profile and guardian_link are written by
-- every ward's ordinary sign-up and by the local ward seed. The fixture guards on those two
-- canonical tables apply only to a ward enrolled in dispatch_fixture_graph_epoch; any other
-- ward's writes are untouched. A boolean only; it reveals no fixture row.
CREATE FUNCTION public.dispatch_fixture_ward_enrolled(ward uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
  SELECT ward IS NOT NULL AND EXISTS (SELECT 1 FROM public.dispatch_fixture_graph_epoch e WHERE e.tenant_id=ward)
$$;
CREATE FUNCTION public.dispatch_fixture_before_graph_dml() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE ward uuid := nullif(current_setting('seats.tenant_id',true),'')::uuid;
BEGIN
  -- RD-3 scoping: skipped only for the two canonical tables in a ward that is not enrolled.
  -- The row trigger still guards every row of an enrolled ward.
  IF NOT (TG_TABLE_NAME IN ('people_profile','guardian_link') AND NOT public.dispatch_fixture_ward_enrolled(ward)) THEN
    IF ward IS NULL THEN RAISE EXCEPTION 'fixture writer ward required'; END IF;
    IF NOT pg_try_advisory_xact_lock(hashtextextended('seats-current-authority-v1',0)) THEN
      RAISE EXCEPTION 'fixture authority busy' USING ERRCODE='55P03';
    END IF;
    IF NOT pg_try_advisory_xact_lock(hashtextextended('seats:fixture-graph:' || ward::text,0)) THEN
      RAISE EXCEPTION 'fixture graph busy' USING ERRCODE='55P03';
    END IF;
  END IF;
  RETURN NULL;
END $$;
DO $$
DECLARE rel text;
BEGIN
  FOREACH rel IN ARRAY ARRAY['guardian_link','people_profile','spouse_pair','person_block','person_block_endpoint',
      'dispatch_fixture_graph_epoch','dispatch_fixture_pair_witness','dispatch_first_sunday_coverage'] LOOP
    EXECUTE format('CREATE TRIGGER fixture_before_graph_dml BEFORE INSERT OR UPDATE OR DELETE ON public.%I FOR EACH STATEMENT EXECUTE FUNCTION public.dispatch_fixture_before_graph_dml()',rel);
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION public.dispatch_fixture_before_graph_dml() FROM PUBLIC;

CREATE FUNCTION public.dispatch_fixture_graph_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE ward uuid;
BEGIN
  IF TG_OP = 'TRUNCATE' THEN RAISE EXCEPTION 'fixture graph truncation unavailable'; END IF;
  IF TG_OP = 'DELETE' THEN ward := OLD.tenant_id; ELSE ward := NEW.tenant_id; END IF;
  -- RD-3 scoping: an ordinary ward (neither side enrolled) is not a fixture graph.
  IF TG_TABLE_NAME IN ('people_profile','guardian_link') AND NOT public.dispatch_fixture_ward_enrolled(ward)
    AND NOT (TG_OP = 'UPDATE' AND public.dispatch_fixture_ward_enrolled(OLD.tenant_id)) THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF ward::text IS DISTINCT FROM current_setting('seats.tenant_id',true) THEN RAISE EXCEPTION 'foreign fixture ward'; END IF;
  IF TG_OP = 'UPDATE' AND NEW.tenant_id <> OLD.tenant_id THEN RAISE EXCEPTION 'ward change unavailable'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('seats:fixture-graph:' || ward::text,0));
  UPDATE public.dispatch_fixture_graph_epoch SET revision=revision+1 WHERE tenant_id=ward;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;

DO $$
DECLARE rel text;
BEGIN
  FOREACH rel IN ARRAY ARRAY['guardian_link','people_profile','spouse_pair','person_block','person_block_endpoint'] LOOP
    EXECUTE format('CREATE TRIGGER fixture_graph_change BEFORE INSERT OR UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.dispatch_fixture_graph_change()',rel);
    EXECUTE format('CREATE TRIGGER fixture_graph_truncate BEFORE TRUNCATE ON public.%I FOR EACH STATEMENT EXECUTE FUNCTION public.dispatch_fixture_graph_change()',rel);
  END LOOP;
END $$;

-- An audited fixture authority supplies complete pair evidence at its observed epoch.
-- This trigger must see all canonical source rows, including private block endpoints.
-- row_security=off fails if the owner would receive an RLS-filtered relation.
CREATE FUNCTION public.dispatch_verify_fixture_pair() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public SET row_security = off AS $$
DECLARE
  observed timestamptz;
  canonical_guardians uuid[];
  canonical_blocks uuid[];
  canonical_spouses boolean;
  witness public.dispatch_fixture_pair_witness%ROWTYPE;
BEGIN
  IF NEW.tenant_id::text IS DISTINCT FROM current_setting('seats.tenant_id',true) THEN RAISE EXCEPTION 'foreign fixture ward'; END IF;
  -- Same lock order as publication. The provisioning entry must acquire both locks
  -- in separate commands before inserting, so its source observations follow waits.
  PERFORM 1 FROM public.occurrence WHERE tenant_id=NEW.tenant_id AND occurrence_id=NEW.occurrence_id FOR UPDATE;
  PERFORM pg_advisory_xact_lock(hashtextextended('seats:fixture-graph:' || NEW.tenant_id::text,0));
  SELECT w.* INTO STRICT witness FROM public.dispatch_fixture_pair_witness w
    WHERE (w.tenant_id,w.occurrence_id,w.coverage_id)=(NEW.tenant_id,NEW.occurrence_id,NEW.coverage_id);
  IF to_jsonb(jsonb_populate_record(NULL::public.dispatch_first_sunday_coverage,to_jsonb(witness))) IS DISTINCT FROM to_jsonb(NEW)
    THEN RAISE EXCEPTION 'fixture selection mismatch'; END IF;
  observed := clock_timestamp();
  IF current_setting('transaction_isolation') <> 'read committed'
    OR NEW.revoked_at IS NOT NULL OR NOT (NEW.effective_from <= observed AND observed < NEW.effective_until)
    OR NOT EXISTS (SELECT 1 FROM public.dispatch_publication_producer_configuration pc
      WHERE (pc.tenant_id,pc.occurrence_id,pc.configuration_revision)=(NEW.tenant_id,NEW.occurrence_id,witness.configuration_revision)
      AND pc.xmin::text=(txid_current()%4294967296)::text AND pc.qualification='synthetic-fixture'
      AND (pc.source_input_version,pc.fixture_ref,pc.source_authority_ref,pc.source_revision)=
          (NEW.input_version,NEW.fixture_ref,NEW.authority_ref,NEW.source_revision)
      AND pc.effective_from<=observed AND observed<pc.effective_to)
    OR NOT EXISTS (SELECT 1 FROM public.dispatch_fixture_graph_epoch e WHERE e.tenant_id=NEW.tenant_id AND e.revision=NEW.graph_revision)
    OR NOT EXISTS (SELECT 1 FROM public.occurrence o
      JOIN public.ride_request q ON (q.tenant_id,q.occurrence_id)=(o.tenant_id,o.occurrence_id)
      JOIN public.supply_offer f ON (f.tenant_id,f.occurrence_id)=(o.tenant_id,o.occurrence_id)
      WHERE (o.tenant_id,o.occurrence_id)=(NEW.tenant_id,NEW.occurrence_id) AND o.kind='sunday'
      AND o.status='scheduled' AND o.publication_revision=0 AND o.input_version=NEW.input_version
      AND q.request_id=NEW.request_id AND q.requested_by=NEW.rider_id AND f.offer_id=NEW.offer_id
      AND f.driver_person_id=NEW.driver_id AND f.status='confirmed'
      AND ARRAY(SELECT rp.person_id FROM public.request_person rp WHERE rp.tenant_id=q.tenant_id AND rp.request_id=q.request_id)=ARRAY[NEW.rider_id]
      AND ARRAY(SELECT fl.leg::text FROM public.supply_offer_leg fl WHERE fl.tenant_id=f.tenant_id AND fl.offer_id=f.offer_id)=ARRAY['outbound']
      AND NOT EXISTS (SELECT FROM public.ride_request x WHERE (x.tenant_id,x.occurrence_id)=(o.tenant_id,o.occurrence_id) AND x.request_id<>q.request_id)
      AND NOT EXISTS (SELECT FROM public.request_rider_leg x WHERE (x.tenant_id,x.occurrence_id)=(o.tenant_id,o.occurrence_id) AND x.active AND x.person_id<>NEW.rider_id)
      AND NOT EXISTS (SELECT FROM public.supply_offer x WHERE (x.tenant_id,x.occurrence_id)=(o.tenant_id,o.occurrence_id) AND x.status='confirmed' AND x.offer_id<>f.offer_id)
      AND NOT EXISTS (SELECT FROM public.supply_ride_along x WHERE x.tenant_id=f.tenant_id AND x.offer_id=f.offer_id)
      AND NOT EXISTS (SELECT FROM public.supply_offer_leg_ride_along x WHERE x.tenant_id=f.tenant_id AND x.offer_id=f.offer_id)
      AND (NEW.contact_decision='withheld' OR EXISTS (SELECT FROM public.contact_point cp
        WHERE (cp.tenant_id,cp.person_id,cp.contact_id)=(NEW.tenant_id,NEW.rider_id,NEW.contact_id)
          AND cp.kind='phone' AND cp.state='verified' AND cp.retired_at IS NULL))
      AND (SELECT count(*) FROM public.people_profile p WHERE p.tenant_id=o.tenant_id AND p.person_id IN (NEW.rider_id,NEW.driver_id)
        AND p.account_state='claimed' AND extract(year FROM age(o.local_date,p.birth_date)) >= 18)=2)
    THEN RAISE EXCEPTION 'fixture pair unavailable'; END IF;

  SELECT ARRAY(SELECT g.link_id FROM public.guardian_link g WHERE g.tenant_id=NEW.tenant_id
    AND g.adult_id IN (NEW.rider_id,NEW.driver_id) AND g.minor_id IN (NEW.rider_id,NEW.driver_id) AND g.state='accepted' AND g.ended_at IS NULL
    ORDER BY g.link_id) INTO canonical_guardians;
  SELECT EXISTS(SELECT 1 FROM public.spouse_pair s WHERE s.tenant_id=NEW.tenant_id
    AND s.left_person_id IN (NEW.rider_id,NEW.driver_id) AND s.right_person_id IN (NEW.rider_id,NEW.driver_id)) INTO canonical_spouses;
  IF EXISTS(SELECT 1 FROM public.spouse_pair s WHERE s.tenant_id=NEW.tenant_id AND s.left_person_id IN (NEW.rider_id,NEW.driver_id)
      AND s.right_person_id IN (NEW.rider_id,NEW.driver_id) AND s.confirmed_at>observed)
    OR EXISTS(SELECT 1 FROM public.guardian_link g WHERE g.tenant_id=NEW.tenant_id AND g.adult_id IN (NEW.rider_id,NEW.driver_id)
      AND g.minor_id IN (NEW.rider_id,NEW.driver_id) AND g.state='accepted' AND g.ended_at IS NULL
      AND (g.accepted_at IS NULL OR g.accepted_at>observed))
    OR EXISTS(SELECT 1 FROM public.person_block b WHERE b.tenant_id=NEW.tenant_id AND b.revoked_at IS NULL
      AND (SELECT count(DISTINCT e.side) FROM public.person_block_endpoint e
        WHERE (e.tenant_id,e.block_id)=(b.tenant_id,b.block_id))<>2)
    THEN RAISE EXCEPTION 'incomplete fixture source'; END IF;
  SELECT ARRAY(SELECT b.block_id FROM public.person_block b WHERE b.tenant_id=NEW.tenant_id AND b.revoked_at IS NULL
    AND EXISTS(SELECT 1 FROM public.person_block_endpoint l JOIN public.person_block_endpoint r USING (tenant_id,block_id)
      WHERE (l.tenant_id,l.block_id)=(b.tenant_id,b.block_id) AND l.side='left' AND r.side='right'
      AND l.person_id IN (NEW.rider_id,NEW.driver_id) AND r.person_id IN (NEW.rider_id,NEW.driver_id)) ORDER BY b.block_id) INTO canonical_blocks;
  IF (witness.guardian_ids,witness.spouses,witness.block_ids) IS DISTINCT FROM
     (canonical_guardians,canonical_spouses,canonical_blocks) THEN RAISE EXCEPTION 'fixture evidence mismatch'; END IF;

  RETURN NEW;
END $$;
CREATE TRIGGER verify_fixture_pair BEFORE INSERT ON public.dispatch_first_sunday_coverage
  FOR EACH ROW EXECUTE FUNCTION public.dispatch_verify_fixture_pair();

CREATE FUNCTION public.dispatch_fixture_evidence_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP='UPDATE' AND TG_TABLE_NAME='dispatch_first_sunday_coverage' THEN
    IF OLD.tenant_id::text=current_setting('seats.tenant_id',true) AND OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
      AND (to_jsonb(OLD)-'revoked_at')=(to_jsonb(NEW)-'revoked_at') THEN
      PERFORM pg_advisory_xact_lock(hashtextextended('seats:fixture-graph:' || OLD.tenant_id::text,0));
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'immutable fixture evidence';
END $$;
DO $$
DECLARE rel text;
BEGIN
  FOREACH rel IN ARRAY ARRAY['dispatch_first_sunday_coverage','dispatch_fixture_pair_witness'] LOOP
    EXECUTE format('CREATE TRIGGER freeze_fixture_evidence BEFORE UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.dispatch_fixture_evidence_guard()',rel);
    EXECUTE format('CREATE TRIGGER freeze_fixture_table BEFORE TRUNCATE ON public.%I FOR EACH STATEMENT EXECUTE FUNCTION public.dispatch_fixture_evidence_guard()',rel);
  END LOOP;
END $$;

-- The application sees only the selected pair decisions. No raw block or review IDs.
CREATE VIEW public.dispatch_current_fixture_pair WITH (security_barrier=true) AS
 SELECT w.tenant_id,w.occurrence_id,w.coverage_id,w.graph_source_ref,w.graph_revision,
   w.spouses,cardinality(w.block_ids)>0 AS blocked
 FROM public.dispatch_fixture_pair_witness w JOIN public.dispatch_first_sunday_coverage c USING (tenant_id,occurrence_id,coverage_id)
 JOIN public.dispatch_fixture_graph_epoch e
   ON e.tenant_id=w.tenant_id AND e.revision=w.graph_revision
 WHERE c.revoked_at IS NULL AND c.effective_from<=clock_timestamp() AND clock_timestamp()<c.effective_until
   AND w.tenant_id::text=current_setting('seats.tenant_id',true)
   AND EXISTS (SELECT 1 FROM public.membership m WHERE m.tenant_id=w.tenant_id
     AND m.person_id::text=current_setting('seats.actor_id',true)
     AND m.capabilities @> ARRAY['member','super-leader']::text[]);
REVOKE ALL ON public.dispatch_fixture_pair_witness,public.dispatch_fixture_graph_epoch FROM PUBLIC,seats_app;
REVOKE ALL ON FUNCTION public.dispatch_verify_fixture_pair(),public.dispatch_fixture_graph_change(),
  public.dispatch_fixture_evidence_guard() FROM PUBLIC;
GRANT SELECT ON public.dispatch_current_fixture_pair TO seats_app;

-- Ordinary owner-only continuation of the qualified planning/configuration writer.
-- Key-only interface: relationship decisions and contact selections come from
-- independently recorded evidence, never request JSON or default booleans.
CREATE FUNCTION public.provision_first_sunday_fixture_pair(
  ward uuid, occurrence_key uuid, coverage_key uuid, expected_revision bigint,
  fixture text, source_authority text, source_version integer, config_revision_key text)
RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY INVOKER
SET search_path = pg_catalog, public SET row_security = off AS $$
DECLARE inserted uuid;
BEGIN
  IF current_user<>session_user OR current_user IN ('seats_app','seats_worker','seats_publication_worker')
    OR current_setting('seats.tenant_id',true) IS DISTINCT FROM ward::text
    OR current_setting('transaction_isolation')<>'read committed'
    THEN RAISE EXCEPTION 'fixture writer unavailable'; END IF;
  IF NOT pg_try_advisory_xact_lock(hashtextextended('seats-current-authority-v1',0)) THEN
    RAISE EXCEPTION 'fixture authority busy' USING ERRCODE='55P03';
  END IF;
  PERFORM 1 FROM public.occurrence WHERE tenant_id=ward AND occurrence_id=occurrence_key FOR UPDATE;
  PERFORM pg_advisory_xact_lock(hashtextextended('seats:occ-input:' || ward::text || ':' || occurrence_key::text,0));
  PERFORM pg_advisory_xact_lock(hashtextextended('seats:fixture-graph:' || ward::text,0));
  INSERT INTO public.dispatch_first_sunday_coverage
    SELECT (jsonb_populate_record(NULL::public.dispatch_first_sunday_coverage,to_jsonb(w))).*
    FROM public.dispatch_fixture_pair_witness w
    WHERE (w.tenant_id,w.occurrence_id,w.coverage_id,w.graph_revision)=(ward,occurrence_key,coverage_key,expected_revision)
      AND (w.fixture_ref,w.authority_ref,w.source_revision,w.configuration_revision)=(fixture,source_authority,source_version,config_revision_key)
    RETURNING coverage_id INTO STRICT inserted;
  RETURN inserted;
END $$;
REVOKE ALL ON FUNCTION public.provision_first_sunday_fixture_pair(uuid,uuid,uuid,bigint,text,text,integer,text) FROM PUBLIC;

-- Prevent epoch reuse, including after all witness rows are retired.
CREATE FUNCTION public.dispatch_fixture_epoch_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
  IF TG_OP IN ('INSERT','UPDATE') THEN
    IF NEW.tenant_id::text IS DISTINCT FROM current_setting('seats.tenant_id',true) THEN RAISE EXCEPTION 'foreign fixture ward'; END IF;
  END IF;
  IF TG_OP='INSERT' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('seats:fixture-graph:' || NEW.tenant_id::text,0));
    IF NEW.revision=1 THEN RETURN NEW; END IF;
  ELSIF TG_OP='UPDATE' THEN
    IF NEW.tenant_id=OLD.tenant_id AND NEW.revision=OLD.revision+1 THEN
      PERFORM pg_advisory_xact_lock(hashtextextended('seats:fixture-graph:' || NEW.tenant_id::text,0));
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'fixture epoch cannot be reset';
END $$;
CREATE TRIGGER fixture_epoch_transition BEFORE INSERT OR UPDATE OR DELETE ON public.dispatch_fixture_graph_epoch
  FOR EACH ROW EXECUTE FUNCTION public.dispatch_fixture_epoch_guard();
CREATE TRIGGER fixture_epoch_truncate BEFORE TRUNCATE ON public.dispatch_fixture_graph_epoch
  FOR EACH STATEMENT EXECUTE FUNCTION public.dispatch_fixture_epoch_guard();
REVOKE ALL ON FUNCTION public.dispatch_fixture_epoch_guard() FROM PUBLIC;

-- Narrow read for the invoker trigger. INT binds SELECT on this view and
-- INSERT on the witness table to the explicitly admitted recorder only.
CREATE TABLE public.dispatch_fixture_recorder_scope (
  recorder name NOT NULL, tenant_id uuid NOT NULL REFERENCES public.dispatch_fixture_graph_epoch,
  PRIMARY KEY (recorder,tenant_id)
);
REVOKE ALL ON public.dispatch_fixture_recorder_scope FROM PUBLIC,seats_app;
CREATE VIEW public.dispatch_fixture_recorder_epoch WITH (security_barrier=true) AS
  SELECT e.tenant_id,e.revision FROM public.dispatch_fixture_graph_epoch e
  JOIN public.dispatch_fixture_recorder_scope r ON r.tenant_id=e.tenant_id AND r.recorder=session_user
  WHERE e.tenant_id::text=current_setting('seats.tenant_id',true);
REVOKE ALL ON public.dispatch_fixture_recorder_epoch FROM PUBLIC,seats_app;

-- Accept a source edition only while that exact epoch is current. The approved
-- recorder owns the three review records; the provisioning interface cannot
-- create them. No recorder or provisioning privileges are installed by this draft.
CREATE FUNCTION public.dispatch_admit_fixture_witness() RETURNS trigger
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path=pg_catalog,public AS $$
BEGIN
  IF current_user<>session_user OR current_user IN ('seats_app','seats_worker','seats_publication_worker')
    OR current_setting('seats.tenant_id',true) IS DISTINCT FROM NEW.tenant_id::text
    OR current_setting('transaction_isolation')<>'read committed' OR NEW.revoked_at IS NOT NULL
    THEN RAISE EXCEPTION 'fixture witness unavailable'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('seats:fixture-graph:' || NEW.tenant_id::text,0));
  IF NOT EXISTS (SELECT 1 FROM public.dispatch_fixture_recorder_epoch e
      WHERE e.tenant_id=NEW.tenant_id AND e.revision=NEW.graph_revision) THEN
    RAISE EXCEPTION 'fixture witness epoch unavailable';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER accept_fixture_witness BEFORE INSERT ON public.dispatch_fixture_pair_witness
  FOR EACH ROW EXECUTE FUNCTION public.dispatch_admit_fixture_witness();
REVOKE ALL ON FUNCTION public.dispatch_admit_fixture_witness() FROM PUBLIC;
