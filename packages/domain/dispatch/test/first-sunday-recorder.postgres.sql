-- Run as the admitted recorder login. Supply an independently recorded, unused
-- fictional witness as psql variable witness_json and an explicitly unbound
-- fixture ward as foreign_ward. No credentials or fixture data in this file.
BEGIN ISOLATION LEVEL READ COMMITTED;
SELECT set_config('seats.test_witness', :'witness_json',true),
       set_config('seats.test_foreign_ward', :'foreign_ward'::uuid::text,true);
DO $$
DECLARE w public.dispatch_fixture_pair_witness%ROWTYPE;
BEGIN
  w:=jsonb_populate_record(NULL::public.dispatch_fixture_pair_witness,current_setting('seats.test_witness')::jsonb);
  PERFORM set_config('seats.tenant_id',w.tenant_id::text,true);
  IF current_user<>session_user OR NOT EXISTS
    (SELECT FROM public.dispatch_fixture_recorder_epoch WHERE tenant_id=w.tenant_id AND revision=w.graph_revision)
    THEN RAISE EXCEPTION 'mapped recorder epoch unavailable'; END IF;
  BEGIN
    PERFORM revision FROM public.dispatch_fixture_graph_epoch;
    RAISE EXCEPTION 'recorder read raw epochs';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  INSERT INTO public.dispatch_fixture_pair_witness SELECT w.*;
  PERFORM set_config('seats.tenant_id',current_setting('seats.test_foreign_ward'),true);
  IF EXISTS (SELECT FROM public.dispatch_fixture_recorder_epoch) THEN RAISE EXCEPTION 'foreign recorder epoch visible'; END IF;
  w.tenant_id:=current_setting('seats.test_foreign_ward')::uuid;
  BEGIN
    INSERT INTO public.dispatch_fixture_pair_witness SELECT w.*;
    RAISE EXCEPTION 'foreign witness accepted';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM<>'fixture witness epoch unavailable' THEN RAISE; END IF;
  END;
END $$;
ROLLBACK;
