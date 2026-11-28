-- RD-3 (Pair 3, range 0050-0059): promoted from packages/domain/dispatch/sql/proposed-first-sunday-guardian.sql on 21 Nov 2026.
-- Guardian enrollment/snapshot guard (r10). Requires 0052; meant to land with it, the runner applies them back to back. RD-3 added ward scoping for people_profile/guardian_link guards (marked "RD-3 scoping").
-- NOT YET APPLIED TO ANY DATABASE: promoted source-side only, no PostgreSQL run.
-- Unnumbered, fresh unprovisioned fixture only. Apply atomically with the r10
-- guard change. No enrollment, grants, records, startup or roles are installed.
-- Do not grandfather a guardian stream whose acceptance was caller-supplied.
DO $$ BEGIN
  IF EXISTS (SELECT FROM public.dispatch_pair_mutation WHERE domain='guardian') THEN
    RAISE EXCEPTION 'existing guardian edition requires separate reconciliation';
  END IF;
END $$;

CREATE TABLE public.dispatch_guardian_enrollment (
  binding_id uuid NOT NULL, tenant_id uuid NOT NULL,
  domain text NOT NULL CHECK(domain='guardian'),
  low_id uuid NOT NULL, high_id uuid NOT NULL CHECK(low_id<high_id),
  PRIMARY KEY(binding_id,low_id,high_id),
  FOREIGN KEY(binding_id,tenant_id,domain) REFERENCES public.dispatch_pair_producer(binding_id,tenant_id,domain),
  FOREIGN KEY(tenant_id,low_id) REFERENCES public.people_profile(tenant_id,person_id),
  FOREIGN KEY(tenant_id,high_id) REFERENCES public.people_profile(tenant_id,person_id)
);
CREATE TABLE public.dispatch_guardian_capture (
  binding_id uuid NOT NULL, tenant_id uuid NOT NULL, low_id uuid NOT NULL, high_id uuid NOT NULL,
  position bigint NOT NULL CHECK(position>0), event_id uuid NOT NULL UNIQUE,
  original_transaction bigint NOT NULL, original_login name NOT NULL,
  change_kind text NOT NULL CHECK(change_kind IN ('enroll','INSERT','UPDATE','DELETE')), link_id uuid,
  CHECK ((change_kind='enroll')=(link_id IS NULL)),
  PRIMARY KEY(binding_id,low_id,high_id,position),
  FOREIGN KEY(binding_id,low_id,high_id) REFERENCES public.dispatch_guardian_enrollment
);
REVOKE ALL ON public.dispatch_guardian_enrollment,public.dispatch_guardian_capture FROM PUBLIC,seats_app;

-- Private bridge between the canonical AFTER ROW event and r10. Caller cannot
-- submit an event/position/edition, read private guardian rows, or select a login.
CREATE FUNCTION public.dispatch_emit_guardian_position(ward uuid, a uuid, b uuid, op text, link uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public SET row_security=off AS $$
DECLARE binding uuid; next_position bigint; event uuid:=gen_random_uuid();
BEGIN
  -- RD-3 scoping (not in the proposed draft): a ward with no active guardian producer has no
  -- fixture pair depending on guardian_link, so its ordinary writes are not constrained here.
  IF op<>'enroll' AND NOT EXISTS (SELECT FROM public.dispatch_pair_producer p
      WHERE p.domain='guardian' AND p.revoked_at IS NULL AND p.tenant_id=ward) THEN RETURN; END IF;
  IF ward::text IS DISTINCT FROM current_setting('seats.tenant_id',true) OR current_setting('transaction_isolation')<>'read committed'
    THEN RAISE EXCEPTION 'guardian writer scope unavailable'; END IF;
  SELECT p.binding_id INTO binding FROM public.dispatch_pair_producer p
    JOIN public.dispatch_guardian_enrollment e ON e.binding_id=p.binding_id AND e.tenant_id=p.tenant_id
    WHERE p.domain='guardian' AND p.revoked_at IS NULL AND p.tenant_id=ward
      AND e.low_id=least(a,b) AND e.high_id=greatest(a,b);
  IF binding IS NULL THEN
    IF op='enroll' THEN RAISE EXCEPTION 'guardian binding unavailable'; END IF;
    RETURN; -- No selected fixture pair depends on this change.
  END IF;
  SELECT coalesce(max(c.position),0)+1 INTO next_position FROM public.dispatch_guardian_capture c
    WHERE c.binding_id=binding AND c.low_id=least(a,b) AND c.high_id=greatest(a,b);
  INSERT INTO public.dispatch_guardian_capture VALUES
    (binding,ward,least(a,b),greatest(a,b),next_position,event,txid_current(),session_user,op,link);
  INSERT INTO public.dispatch_pair_mutation(tenant_id,domain,binding_id,low_id,high_id,position,event_id,source_edition)
    VALUES(ward,'guardian',binding,least(a,b),greatest(a,b),next_position,event,event::text);
END $$;

CREATE FUNCTION public.dispatch_guardian_after_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public SET row_security=off AS $$
BEGIN
  IF TG_TABLE_NAME='dispatch_guardian_enrollment' THEN
    IF NOT EXISTS (SELECT FROM public.dispatch_pair_producer p WHERE p.binding_id=NEW.binding_id
      AND p.tenant_id=NEW.tenant_id AND p.domain='guardian' AND p.revoked_at IS NULL)
      THEN RAISE EXCEPTION 'inactive guardian binding'; END IF;
    PERFORM public.dispatch_emit_guardian_position(NEW.tenant_id,NEW.low_id,NEW.high_id,'enroll',NULL);
    RETURN NULL;
  END IF;
  IF TG_OP<>'INSERT' THEN
    PERFORM public.dispatch_emit_guardian_position(OLD.tenant_id,OLD.adult_id,OLD.minor_id,TG_OP,OLD.link_id);
  END IF;
  IF TG_OP='INSERT' THEN
    PERFORM public.dispatch_emit_guardian_position(NEW.tenant_id,NEW.adult_id,NEW.minor_id,TG_OP,NEW.link_id);
  ELSIF TG_OP='UPDATE' THEN
    IF (least(OLD.adult_id,OLD.minor_id),greatest(OLD.adult_id,OLD.minor_id)) IS DISTINCT FROM
        (least(NEW.adult_id,NEW.minor_id),greatest(NEW.adult_id,NEW.minor_id)) THEN
      PERFORM public.dispatch_emit_guardian_position(NEW.tenant_id,NEW.adult_id,NEW.minor_id,TG_OP,NEW.link_id);
    END IF;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER fixture_before_graph_dml BEFORE INSERT OR UPDATE OR DELETE ON public.dispatch_guardian_enrollment
  FOR EACH STATEMENT EXECUTE FUNCTION public.dispatch_fixture_before_graph_dml();
CREATE TRIGGER guardian_enrolled AFTER INSERT ON public.dispatch_guardian_enrollment
  FOR EACH ROW EXECUTE FUNCTION public.dispatch_guardian_after_change();
CREATE TRIGGER guardian_accepted AFTER INSERT OR UPDATE OR DELETE ON public.guardian_link
  FOR EACH ROW EXECUTE FUNCTION public.dispatch_guardian_after_change();

-- Captured and r10 positions commit/roll back with the owner's original tuple.
-- r10 invokes this from its definer guard for EVERY guardian mutation. No app
-- role is admitted as an independent producer, even on a matching tenant.
CREATE FUNCTION public.dispatch_is_captured_guardian(m public.dispatch_pair_mutation) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,public SET row_security=off AS $$
  SELECT m.domain='guardian' AND EXISTS (SELECT FROM public.dispatch_guardian_capture c
    JOIN public.dispatch_pair_producer p ON p.binding_id=c.binding_id AND p.tenant_id=c.tenant_id
    WHERE p.domain='guardian' AND p.revoked_at IS NULL AND c.original_transaction=txid_current()
      AND c.original_login=session_user AND c.tenant_id::text=current_setting('seats.tenant_id',true)
      AND (c.tenant_id,c.binding_id,c.low_id,c.high_id,c.position,c.event_id,c.event_id::text)=
          (m.tenant_id,m.binding_id,m.low_id,m.high_id,m.position,m.event_id,m.source_edition))
$$;

-- Complete-read owner required. row_security=off makes a filtered source fail.
CREATE FUNCTION public.dispatch_guardian_snapshot(ward uuid, low_person uuid, high_person uuid) RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,public SET row_security=off AS $$
  WITH links AS MATERIALIZED (
    SELECT link_id,state,accepted_at,ended_at FROM public.guardian_link
    WHERE tenant_id=ward AND ((adult_id=low_person AND minor_id=high_person)
      OR (adult_id=high_person AND minor_id=low_person))
  )
  SELECT CASE WHEN EXISTS(SELECT FROM links WHERE state IN ('proposed','disputed')
      OR (state='accepted' AND (accepted_at IS NULL OR accepted_at>statement_timestamp() OR ended_at IS NOT NULL)))
    THEN NULL ELSE coalesce((SELECT jsonb_agg(link_id ORDER BY link_id) FROM links
      WHERE state='accepted' AND ended_at IS NULL),'[]'::jsonb) END
$$;
-- Validate even a direct INSERT by the bound guardian producer; r10 still
-- checks session_user, directional references, expected review, head and epoch.
CREATE FUNCTION public.dispatch_guardian_require_snapshot() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public SET row_security=off AS $$
BEGIN
  IF NEW.domain='guardian' AND (NOT EXISTS (SELECT 1 FROM public.dispatch_fixture_pair_witness w
      WHERE (w.tenant_id,w.occurrence_id,w.coverage_id)=(NEW.tenant_id,NEW.occurrence_id,NEW.coverage_id)
        AND w.revoked_at IS NULL AND w.effective_from<=clock_timestamp() AND clock_timestamp()<w.effective_until)
    OR NEW.facts IS DISTINCT FROM
      public.dispatch_guardian_snapshot(NEW.tenant_id,NEW.low_id,NEW.high_id)
    OR NOT EXISTS (SELECT FROM public.dispatch_guardian_capture c WHERE
      (c.tenant_id,c.binding_id,c.low_id,c.high_id,c.position,c.event_id::text)=
      (NEW.tenant_id,NEW.binding_id,NEW.low_id,NEW.high_id,NEW.position,NEW.source_edition))) THEN
    RAISE EXCEPTION 'guardian snapshot unavailable';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guardian_require_snapshot BEFORE INSERT ON public.dispatch_pair_completion
  FOR EACH ROW EXECUTE FUNCTION public.dispatch_guardian_require_snapshot();

-- Only the independently admitted guardian producer may request completion.
-- No caller-furnished guardian facts, login, transaction or successor position.
CREATE FUNCTION public.dispatch_complete_guardian(ward uuid, occ uuid, coverage uuid, rider uuid, driver uuid,
  binding uuid, expected_position bigint, edition text, graph bigint, review text, forward_ref text, reverse_ref text)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,public SET row_security=off AS $$
DECLARE current_facts jsonb;
BEGIN
  IF ward::text IS DISTINCT FROM current_setting('seats.tenant_id',true)
    OR session_user IN ('seats_app','seats_worker','seats_publication_worker')
    OR current_setting('transaction_isolation')<>'read committed'
    THEN RAISE EXCEPTION 'guardian completion unavailable'; END IF;
  IF NOT pg_try_advisory_xact_lock(hashtextextended('seats-current-authority-v1',0))
    THEN RAISE EXCEPTION 'guardian authority busy' USING ERRCODE='55P03'; END IF;
  IF NOT pg_try_advisory_xact_lock(hashtextextended('seats:fixture-graph:'||ward::text,0))
    THEN RAISE EXCEPTION 'guardian completion busy' USING ERRCODE='55P03'; END IF;
  IF NOT EXISTS (SELECT FROM public.dispatch_fixture_pair_witness w JOIN public.dispatch_pair_producer p
      ON p.tenant_id=w.tenant_id AND p.binding_id=binding AND p.domain='guardian'
      AND p.producer_login=session_user AND p.revoked_at IS NULL
      WHERE (w.tenant_id,w.occurrence_id,w.coverage_id,w.rider_id,w.driver_id,w.graph_revision,w.guardian_review_ref)=
        (ward,occ,coverage,rider,driver,graph,review))
    THEN RAISE EXCEPTION 'guardian completion unavailable'; END IF;
  current_facts:=public.dispatch_guardian_snapshot(ward,least(rider,driver),greatest(rider,driver));
  IF current_facts IS NULL THEN RAISE EXCEPTION 'guardian snapshot unresolved'; END IF;
  INSERT INTO public.dispatch_pair_completion
    (tenant_id,occurrence_id,coverage_id,domain,binding_id,low_id,high_id,position,source_edition,graph_revision,
     review_ref,rider_to_driver_ref,driver_to_rider_ref,facts)
    VALUES(ward,occ,coverage,'guardian',binding,least(rider,driver),greatest(rider,driver),expected_position,edition,graph,
      review,forward_ref,reverse_ref,current_facts);
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.dispatch_emit_guardian_position(uuid,uuid,uuid,text,uuid),
  public.dispatch_guardian_after_change(),public.dispatch_is_captured_guardian(public.dispatch_pair_mutation),
  public.dispatch_guardian_snapshot(uuid,uuid,uuid),public.dispatch_guardian_require_snapshot(),
  public.dispatch_complete_guardian(uuid,uuid,uuid,uuid,uuid,uuid,bigint,text,bigint,text,text,text) FROM PUBLIC;

-- Reuse the r9 immutable evidence guard for these private append-only relations.
DO $$
DECLARE rel text;
BEGIN
  FOREACH rel IN ARRAY ARRAY['dispatch_guardian_enrollment','dispatch_guardian_capture'] LOOP
    EXECUTE format('CREATE TRIGGER immutable_guardian BEFORE UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.dispatch_fixture_evidence_guard()',rel);
    EXECUTE format('CREATE TRIGGER immutable_guardian_table BEFORE TRUNCATE ON public.%I FOR EACH STATEMENT EXECUTE FUNCTION public.dispatch_fixture_evidence_guard()',rel);
  END LOOP;
END $$;

-- Selected readback for the guardian producer to pin its own independent review.
CREATE FUNCTION public.dispatch_guardian_head(ward uuid, occ uuid, coverage uuid, rider uuid, driver uuid,
  binding uuid, graph bigint, review text)
RETURNS TABLE(accepted_position text,source_edition text)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,public SET row_security=off AS $$
  SELECT c.position::text,c.event_id::text FROM public.dispatch_guardian_capture c
  JOIN public.dispatch_pair_producer p ON p.binding_id=c.binding_id AND p.tenant_id=c.tenant_id
    AND p.domain='guardian' AND p.producer_login=session_user AND p.revoked_at IS NULL
  JOIN public.dispatch_fixture_pair_witness w ON w.tenant_id=c.tenant_id AND w.occurrence_id=occ AND w.coverage_id=coverage
    AND w.rider_id=rider AND w.driver_id=driver AND w.graph_revision=graph AND w.guardian_review_ref=review
    AND w.revoked_at IS NULL AND w.effective_from<=clock_timestamp() AND clock_timestamp()<w.effective_until
  JOIN public.dispatch_fixture_graph_epoch e ON e.tenant_id=c.tenant_id AND e.revision=w.graph_revision
  WHERE c.tenant_id=ward AND c.binding_id=binding AND c.low_id=least(rider,driver) AND c.high_id=greatest(rider,driver)
    AND ward::text=current_setting('seats.tenant_id',true) AND current_setting('transaction_isolation')='read committed'
    AND session_user NOT IN ('seats_app','seats_worker','seats_publication_worker')
  ORDER BY c.position DESC LIMIT 1
$$;
REVOKE ALL ON FUNCTION public.dispatch_guardian_head(uuid,uuid,uuid,uuid,uuid,uuid,bigint,text) FROM PUBLIC;
