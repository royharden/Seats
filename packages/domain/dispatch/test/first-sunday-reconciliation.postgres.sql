-- Rollback-only producer control for the admitted disposable target.
-- Connect as the independently bound block producer, never as the setup owner.
-- Supply its next accepted event and a complete block receipt for an existing,
-- unused witness at the same graph epoch. The known-good receipt includes BOTH
-- endpoints and an additional frozen household member. No raw values printed.
BEGIN ISOLATION LEVEL READ COMMITTED;
SELECT set_config('seats.tenant_id', :'ward'::uuid::text,true),
  set_config('seats.test_event', :'accepted_event_json',true),
  set_config('seats.test_receipt', :'complete_receipt_json',true);
DO $$
DECLARE
  ev public.dispatch_pair_mutation%ROWTYPE;
  receipt public.dispatch_pair_completion%ROWTYPE;
  saved_facts jsonb;
  affected integer;
BEGIN
  ev:=jsonb_populate_record(NULL::public.dispatch_pair_mutation,current_setting('seats.test_event')::jsonb);
  receipt:=jsonb_populate_record(NULL::public.dispatch_pair_completion,current_setting('seats.test_receipt')::jsonb);
  IF ev.domain<>'block' OR receipt.domain<>'block' OR jsonb_array_length(receipt.facts)<3
    THEN RAISE EXCEPTION 'need expanded block fixture'; END IF;
  INSERT INTO public.dispatch_pair_mutation SELECT ev.*;
  GET DIAGNOSTICS affected=ROW_COUNT;
  IF affected<>1 THEN RAISE EXCEPTION 'expected fresh event'; END IF;
  INSERT INTO public.dispatch_pair_mutation SELECT ev.*;
  GET DIAGNOSTICS affected=ROW_COUNT;
  IF affected<>0 THEN RAISE EXCEPTION 'event replay changed position'; END IF;

  saved_facts:=receipt.facts;
  receipt.facts:=saved_facts-0;
  BEGIN
    INSERT INTO public.dispatch_pair_completion SELECT receipt.*;
    RAISE EXCEPTION 'partial frozen endpoints accepted';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM<>'contradictory relationship receipt' THEN RAISE; END IF;
  END;
  receipt.facts:=saved_facts;
  receipt.source_edition:=ev.source_edition || '-other';
  BEGIN
    INSERT INTO public.dispatch_pair_completion SELECT receipt.*;
    RAISE EXCEPTION 'foreign edition accepted';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM<>'relationship edition unavailable' THEN RAISE; END IF;
  END;
  receipt.source_edition:=ev.source_edition;
  INSERT INTO public.dispatch_pair_completion SELECT receipt.*;
  GET DIAGNOSTICS affected=ROW_COUNT;
  IF affected<>1 THEN RAISE EXCEPTION 'complete receipt missing'; END IF;
END $$;
ROLLBACK;
