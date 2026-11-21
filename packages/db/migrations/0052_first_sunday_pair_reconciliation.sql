-- RD-3 (Pair 3, range 0050-0059): promoted verbatim from packages/domain/dispatch/sql/proposed-first-sunday-reconciliation.sql on 21 Nov 2026.
-- Pair producer/mutation/completion streams; replaces dispatch_current_fixture_pair. Requires 0051.
-- NOT YET APPLIED TO ANY DATABASE: promoted source-side only, no PostgreSQL run.
-- Unnumbered companion AFTER the r9 graph proposal, in the same admission
-- transaction. No bindings, roles, records or writer grants are installed.
CREATE TABLE public.dispatch_pair_producer (
  binding_id uuid PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES public.tenant,
  domain text NOT NULL CHECK (domain IN ('guardian','spouse','block')),
  producer_login name NOT NULL, authority_ref text NOT NULL CHECK (btrim(authority_ref)<>''),
  revoked_at timestamptz, UNIQUE (binding_id,tenant_id,domain)
);
CREATE UNIQUE INDEX dispatch_pair_one_producer ON public.dispatch_pair_producer(tenant_id,domain)
  WHERE revoked_at IS NULL;

-- One stream per admitted authority and unordered pair. Position 1 imports an
-- explicitly complete baseline edition; it is still pending until reconciled.
CREATE TABLE public.dispatch_pair_mutation (
  tenant_id uuid NOT NULL, domain text NOT NULL, binding_id uuid NOT NULL,
  low_id uuid NOT NULL, high_id uuid NOT NULL CHECK (low_id<high_id),
  position bigint NOT NULL CHECK(position>0), event_id uuid NOT NULL,
  source_edition text NOT NULL CHECK(btrim(source_edition)<>''),
  PRIMARY KEY (binding_id,low_id,high_id,position),
  UNIQUE (binding_id,low_id,high_id,event_id),
  FOREIGN KEY (binding_id,tenant_id,domain) REFERENCES public.dispatch_pair_producer(binding_id,tenant_id,domain)
);
CREATE TABLE public.dispatch_pair_completion (
  tenant_id uuid NOT NULL, occurrence_id uuid NOT NULL, coverage_id uuid NOT NULL,
  domain text NOT NULL, binding_id uuid NOT NULL, low_id uuid NOT NULL, high_id uuid NOT NULL,
  position bigint NOT NULL, source_edition text NOT NULL, graph_revision bigint NOT NULL,
  review_ref text NOT NULL CHECK (btrim(review_ref)<>''),
  rider_to_driver_ref text NOT NULL CHECK (btrim(rider_to_driver_ref)<>''),
  driver_to_rider_ref text NOT NULL CHECK (btrim(driver_to_rider_ref)<>''),
  -- Domain payload is a sorted array of guardian IDs, spouse boolean, or a
  -- sorted array of frozen block endpoints (including other household members).
  facts jsonb NOT NULL,
  PRIMARY KEY (tenant_id,occurrence_id,coverage_id,domain),
  FOREIGN KEY (tenant_id,occurrence_id,coverage_id) REFERENCES public.dispatch_fixture_pair_witness,
  FOREIGN KEY (binding_id,tenant_id,domain) REFERENCES public.dispatch_pair_producer(binding_id,tenant_id,domain),
  FOREIGN KEY (binding_id,low_id,high_id,position) REFERENCES public.dispatch_pair_mutation
);
REVOKE ALL ON public.dispatch_pair_producer,public.dispatch_pair_mutation,public.dispatch_pair_completion
  FROM PUBLIC,seats_app;

CREATE FUNCTION public.dispatch_guard_pair_evidence() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public SET row_security=off AS $$
DECLARE
  w public.dispatch_fixture_pair_witness%ROWTYPE;
  head public.dispatch_pair_mutation%ROWTYPE;
  prior public.dispatch_pair_mutation%ROWTYPE;
  expected jsonb;
  expected_ref text;
BEGIN
  IF TG_OP IN ('DELETE','TRUNCATE') THEN RAISE EXCEPTION 'immutable relationship evidence'; END IF;
  IF NEW.tenant_id::text IS DISTINCT FROM current_setting('seats.tenant_id',true)
    OR current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION 'invalid evidence scope'; END IF;
  IF TG_TABLE_NAME='dispatch_pair_producer' THEN
    IF TG_OP='INSERT' AND NEW.revoked_at IS NULL THEN RETURN NEW; END IF;
    IF TG_OP='UPDATE' THEN
      IF OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
        AND to_jsonb(NEW)-'revoked_at'=to_jsonb(OLD)-'revoked_at' THEN RETURN NEW; END IF;
    END IF;
    RAISE EXCEPTION 'invalid producer transition';
  END IF;
  IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'immutable relationship evidence'; END IF;
  IF TG_TABLE_NAME='dispatch_pair_mutation' AND NEW.domain='guardian' THEN
    IF NOT public.dispatch_is_captured_guardian(NEW::public.dispatch_pair_mutation) THEN
      RAISE EXCEPTION 'canonical guardian mutation unavailable';
    END IF;
  ELSIF NOT EXISTS (SELECT 1 FROM public.dispatch_pair_producer b
      WHERE (b.tenant_id,b.domain,b.binding_id)=(NEW.tenant_id,NEW.domain,NEW.binding_id)
      AND b.producer_login=session_user AND b.revoked_at IS NULL)
    OR session_user IN ('seats_app','seats_worker','seats_publication_worker') THEN
    RAISE EXCEPTION 'relationship producer unavailable';
  END IF;
  SELECT m.* INTO head FROM public.dispatch_pair_mutation m
    WHERE (m.binding_id,m.low_id,m.high_id)=(NEW.binding_id,NEW.low_id,NEW.high_id)
    ORDER BY m.position DESC LIMIT 1;
  IF TG_TABLE_NAME='dispatch_pair_mutation' THEN
    SELECT m.* INTO prior FROM public.dispatch_pair_mutation m WHERE
      (m.binding_id,m.low_id,m.high_id,m.event_id)=(NEW.binding_id,NEW.low_id,NEW.high_id,NEW.event_id);
    IF FOUND THEN
      IF to_jsonb(prior)=to_jsonb(NEW) THEN RETURN NULL; END IF;
      RAISE EXCEPTION 'relationship event identity conflict';
    END IF;
    IF NEW.position<>coalesce(head.position,0)+1 THEN RAISE EXCEPTION 'relationship stream position conflict'; END IF;
    RETURN NEW;
  END IF;
  IF head.position IS NULL OR (NEW.position,NEW.source_edition) IS DISTINCT FROM (head.position,head.source_edition)
    THEN RAISE EXCEPTION 'relationship edition unavailable'; END IF;
  SELECT witness.* INTO STRICT w FROM public.dispatch_fixture_pair_witness witness
    WHERE (witness.tenant_id,witness.occurrence_id,witness.coverage_id)=(NEW.tenant_id,NEW.occurrence_id,NEW.coverage_id);
  IF (NEW.low_id,NEW.high_id,NEW.graph_revision) IS DISTINCT FROM
       (least(w.rider_id,w.driver_id),greatest(w.rider_id,w.driver_id),w.graph_revision)
    OR NOT EXISTS (SELECT 1 FROM public.dispatch_fixture_graph_epoch e
      WHERE e.tenant_id=NEW.tenant_id AND e.revision=w.graph_revision)
    THEN RAISE EXCEPTION 'relationship witness unavailable'; END IF;
  CASE NEW.domain
    WHEN 'guardian' THEN expected_ref:=w.guardian_review_ref; expected:=to_jsonb(w.guardian_ids);
    WHEN 'spouse' THEN expected_ref:=w.spouse_review_ref; expected:=to_jsonb(w.spouses);
    WHEN 'block' THEN
      expected_ref:=w.block_review_ref;
      -- Compare the producer's entire frozen left/right membership, not merely
      -- the two people or a block ID. r9 separately checks the active pair ID set.
      SELECT coalesce(jsonb_agg(jsonb_build_object('block_id',e.block_id,'side',e.side,'person_id',e.person_id)
        ORDER BY e.block_id,e.side COLLATE "C",e.person_id),'[]'::jsonb) INTO expected
      FROM public.person_block b JOIN public.person_block_endpoint e USING(tenant_id,block_id)
      WHERE b.tenant_id=w.tenant_id AND b.revoked_at IS NULL AND b.block_id=ANY(w.block_ids);
    ELSE RAISE EXCEPTION 'unknown relationship domain';
  END CASE;
  IF NEW.review_ref IS DISTINCT FROM expected_ref OR NEW.facts IS DISTINCT FROM expected
    THEN RAISE EXCEPTION 'contradictory relationship receipt'; END IF;
  RETURN NEW;
END $$;

DO $$
DECLARE rel text;
BEGIN
  FOREACH rel IN ARRAY ARRAY['dispatch_pair_producer','dispatch_pair_mutation','dispatch_pair_completion'] LOOP
    EXECUTE format('CREATE TRIGGER fixture_before_graph_dml BEFORE INSERT OR UPDATE OR DELETE ON public.%I FOR EACH STATEMENT EXECUTE FUNCTION public.dispatch_fixture_before_graph_dml()',rel);
    EXECUTE format('CREATE TRIGGER guard_pair_evidence BEFORE INSERT OR UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.dispatch_guard_pair_evidence()',rel);
    EXECUTE format('CREATE TRIGGER guard_pair_truncate BEFORE TRUNCATE ON public.%I FOR EACH STATEMENT EXECUTE FUNCTION public.dispatch_guard_pair_evidence()',rel);
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION public.dispatch_guard_pair_evidence() FROM PUBLIC;

-- Runnable relational predicate. A later acceptance alone removes the previous
-- receipt from the result. A replacement binding cannot reuse old completions.
CREATE VIEW public.dispatch_completed_pair_witness WITH (security_barrier=true) AS
SELECT c.tenant_id,c.occurrence_id,c.coverage_id,c.graph_revision
FROM public.dispatch_pair_completion c
JOIN public.dispatch_pair_producer b ON b.tenant_id=c.tenant_id AND b.domain=c.domain
  AND b.binding_id=c.binding_id AND b.revoked_at IS NULL
JOIN public.dispatch_pair_mutation m ON m.binding_id=c.binding_id AND m.low_id=c.low_id AND m.high_id=c.high_id
  AND m.position=c.position AND m.source_edition=c.source_edition
WHERE NOT EXISTS (SELECT 1 FROM public.dispatch_pair_mutation later WHERE later.binding_id=m.binding_id
  AND later.low_id=m.low_id AND later.high_id=m.high_id AND later.position>m.position)
GROUP BY c.tenant_id,c.occurrence_id,c.coverage_id,c.graph_revision
HAVING count(*)=3 AND count(DISTINCT c.domain)=3;
REVOKE ALL ON public.dispatch_completed_pair_witness FROM PUBLIC,seats_app;

CREATE FUNCTION public.dispatch_require_pair_completion() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public SET row_security=off AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.dispatch_completed_pair_witness c
    WHERE (c.tenant_id,c.occurrence_id,c.coverage_id,c.graph_revision)=
          (NEW.tenant_id,NEW.occurrence_id,NEW.coverage_id,NEW.graph_revision)) THEN
    RAISE EXCEPTION 'relationship reconciliation unavailable';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER require_pair_completion BEFORE INSERT ON public.dispatch_first_sunday_coverage
  FOR EACH ROW EXECUTE FUNCTION public.dispatch_require_pair_completion();
REVOKE ALL ON FUNCTION public.dispatch_require_pair_completion() FROM PUBLIC;

CREATE OR REPLACE VIEW public.dispatch_current_fixture_pair WITH (security_barrier=true) AS
 SELECT w.tenant_id,w.occurrence_id,w.coverage_id,w.graph_source_ref,w.graph_revision,
   w.spouses,cardinality(w.block_ids)>0 AS blocked,true AS relationship_receipts_current
 FROM public.dispatch_fixture_pair_witness w JOIN public.dispatch_first_sunday_coverage c USING (tenant_id,occurrence_id,coverage_id)
 JOIN public.dispatch_completed_pair_witness done ON (done.tenant_id,done.occurrence_id,done.coverage_id,done.graph_revision)=
   (w.tenant_id,w.occurrence_id,w.coverage_id,w.graph_revision)
 JOIN public.dispatch_fixture_graph_epoch e ON e.tenant_id=w.tenant_id AND e.revision=w.graph_revision
 WHERE c.revoked_at IS NULL AND c.effective_from<=clock_timestamp() AND clock_timestamp()<c.effective_until
   AND w.tenant_id::text=current_setting('seats.tenant_id',true)
   AND EXISTS (SELECT 1 FROM public.membership m WHERE m.tenant_id=w.tenant_id
     AND m.person_id::text=current_setting('seats.actor_id',true)
     AND m.capabilities @> ARRAY['member','super-leader']::text[]);
