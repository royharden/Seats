-- To run ONLY on the admitted disposable target. Include this in the qualified
-- producer-config transaction, before provisioning coverage, as its owner.
-- Bind seats.test_coverage_id to the recorded baseline witness; use current
-- tenant/actor settings for the approved leader. Bind seats.test_contradictory_coverage_id
-- to a second witness independently recorded with the opposite spouse decision. All test changes roll back.
SAVEPOINT graph_cases;
DO $$
DECLARE
  w public.dispatch_fixture_pair_witness%ROWTYPE;
  changed public.dispatch_fixture_pair_witness%ROWTYPE;
  got uuid;
  refused boolean;
BEGIN
  SELECT * INTO STRICT w FROM public.dispatch_fixture_pair_witness
    WHERE tenant_id=current_setting('seats.tenant_id')::uuid AND coverage_id=current_setting('seats.test_coverage_id')::uuid;
  changed := w;
  changed.coverage_id := gen_random_uuid();
  -- A missing attestation cannot authorize a pair.
  BEGIN
    PERFORM public.provision_first_sunday_fixture_pair(w.tenant_id,w.occurrence_id,changed.coverage_id,
      w.graph_revision,w.fixture_ref,w.authority_ref,w.source_revision,w.configuration_revision);
    RAISE EXCEPTION 'accepted missing witness';
  EXCEPTION WHEN no_data_found THEN NULL; END;

  -- Simulate a recorded pair decision that contradicts the canonical spouse facts.
  SELECT * INTO STRICT changed FROM public.dispatch_fixture_pair_witness
    WHERE tenant_id=w.tenant_id AND occurrence_id=w.occurrence_id
      AND coverage_id=current_setting('seats.test_contradictory_coverage_id')::uuid
      AND graph_revision=w.graph_revision AND spouses<>w.spouses;
  refused := false;
  BEGIN
    PERFORM public.provision_first_sunday_fixture_pair(w.tenant_id,w.occurrence_id,changed.coverage_id,
      w.graph_revision,w.fixture_ref,w.authority_ref,w.source_revision,w.configuration_revision);
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'fixture evidence mismatch' THEN RAISE; END IF;
    refused := true;
  END;
  IF NOT refused OR EXISTS(SELECT FROM public.dispatch_first_sunday_coverage c
    WHERE c.tenant_id=w.tenant_id AND c.coverage_id=changed.coverage_id) THEN RAISE EXCEPTION 'bad coverage persisted'; END IF;

  got := public.provision_first_sunday_fixture_pair(w.tenant_id,w.occurrence_id,w.coverage_id,
    w.graph_revision,w.fixture_ref,w.authority_ref,w.source_revision,w.configuration_revision);
  IF got IS DISTINCT FROM w.coverage_id OR NOT EXISTS(SELECT FROM public.dispatch_current_fixture_pair v
    WHERE v.tenant_id=w.tenant_id AND v.occurrence_id=w.occurrence_id AND v.coverage_id=got
      AND v.spouses=w.spouses AND v.blocked=(cardinality(w.block_ids)>0)) THEN RAISE EXCEPTION 'positive missing'; END IF;

  -- Any committed graph edition change invalidates the previously admitted negative or positive.
  UPDATE public.people_profile SET birth_date=birth_date WHERE tenant_id=w.tenant_id AND person_id=w.rider_id;
  IF EXISTS(SELECT FROM public.dispatch_current_fixture_pair v WHERE v.tenant_id=w.tenant_id
    AND v.occurrence_id=w.occurrence_id AND v.coverage_id=got) THEN RAISE EXCEPTION 'old epoch remained current'; END IF;
END $$;
ROLLBACK TO SAVEPOINT graph_cases;
RELEASE SAVEPOINT graph_cases;
