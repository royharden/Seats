-- Unexecuted rollback-only test on the admitted disposable target. Supply a
-- current fully completed witness and an accepted historical guardian link for
-- the two now-adult participants, under a scoped verifier able to see the rows.
-- Validate actual app and producer logins separately. No data is printed.
BEGIN ISOLATION LEVEL READ COMMITTED;
SELECT set_config('seats.tenant_id',:'ward'::uuid::text,true),
       set_config('seats.test_coverage',:'coverage_id'::uuid::text,true),
       set_config('seats.test_occurrence',:'occurrence_id'::uuid::text,true),
       set_config('seats.test_link',:'link_id'::uuid::text,true);
SELECT pg_advisory_xact_lock(hashtextextended('seats-current-authority-v1',0));
DO $$
DECLARE w public.dispatch_fixture_pair_witness%ROWTYPE;
  pos bigint; binding uuid; before_facts jsonb; link uuid:=current_setting('seats.test_link')::uuid;
BEGIN
  SELECT * INTO STRICT w FROM public.dispatch_fixture_pair_witness WHERE tenant_id=current_setting('seats.tenant_id')::uuid
    AND occurrence_id=current_setting('seats.test_occurrence')::uuid AND coverage_id=current_setting('seats.test_coverage')::uuid;
  SELECT c.binding_id,c.position INTO STRICT binding,pos FROM public.dispatch_pair_completion c
    JOIN public.dispatch_completed_pair_witness d USING(tenant_id,occurrence_id,coverage_id,graph_revision)
    WHERE (c.tenant_id,c.occurrence_id,c.coverage_id,c.domain)=(w.tenant_id,w.occurrence_id,w.coverage_id,'guardian');
  before_facts:=public.dispatch_guardian_snapshot(w.tenant_id,least(w.rider_id,w.driver_id),greatest(w.rider_id,w.driver_id));
  IF before_facts IS NULL OR NOT (before_facts ? link::text) THEN RAISE EXCEPTION 'accepted fixture link missing'; END IF;

  -- PL/pgSQL's exception block is a savepoint. Observe the real AFTER trigger
  -- and r10 head before rolling the canonical write and both positions back.
  BEGIN
    UPDATE public.guardian_link SET notices_on=NOT notices_on WHERE tenant_id=w.tenant_id AND link_id=link;
    IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM public.dispatch_guardian_capture c
      JOIN public.dispatch_pair_mutation m USING(tenant_id,binding_id,low_id,high_id,position,event_id)
      WHERE c.binding_id=binding AND c.link_id=link AND c.position=pos+1
      AND c.original_transaction=txid_current() AND c.original_login=session_user AND m.domain='guardian')
      OR public.dispatch_guardian_snapshot(w.tenant_id,least(w.rider_id,w.driver_id),greatest(w.rider_id,w.driver_id))
        IS DISTINCT FROM before_facts
      OR EXISTS (SELECT 1 FROM public.dispatch_completed_pair_witness d
        WHERE (d.tenant_id,d.occurrence_id,d.coverage_id)=(w.tenant_id,w.occurrence_id,w.coverage_id))
      THEN RAISE EXCEPTION 'atomic pending guardian position missing'; END IF;
    RAISE EXCEPTION USING ERRCODE='Z1001', MESSAGE='rollback control';
  EXCEPTION WHEN SQLSTATE 'Z1001' THEN NULL; END;

  IF NOT EXISTS (SELECT 1 FROM public.dispatch_completed_pair_witness d WHERE
      (d.tenant_id,d.occurrence_id,d.coverage_id)=(w.tenant_id,w.occurrence_id,w.coverage_id))
    OR EXISTS (SELECT 1 FROM public.dispatch_guardian_capture c WHERE c.binding_id=binding AND c.link_id=link AND c.position=pos+1)
    THEN RAISE EXCEPTION 'rolled back guardian change remained visible'; END IF;
END $$;
ROLLBACK;
