-- psql -X -v ON_ERROR_STOP=1 -f event-timer-ledger.test.sql against a fresh, disposable database.
-- Synthetic source tables stand in for the r1-authorized writer. This is not an RLS/auth qualification.
\set ON_ERROR_STOP on
BEGIN ISOLATION LEVEL READ COMMITTED;
SET LOCAL plpgsql.check_asserts=on;
CREATE TABLE public.domain_outbox(tenant_id uuid,outbox_id uuid,command_id uuid,intent text,payload jsonb,created_at timestamptz,PRIMARY KEY(tenant_id,outbox_id));
CREATE TABLE public.occurrence(tenant_id uuid,occurrence_id uuid,revision integer,status text,kind text,PRIMARY KEY(tenant_id,occurrence_id));
CREATE TABLE public.one_off_event(tenant_id uuid,occurrence_id uuid,preview_digest text,draft jsonb,PRIMARY KEY(tenant_id,occurrence_id));
CREATE TABLE public.one_off_event_revision(tenant_id uuid,occurrence_id uuid,revision integer,status text,recorded_by uuid,recorded_at timestamptz,preview_digest text,draft jsonb,PRIMARY KEY(tenant_id,occurrence_id,revision));
CREATE TABLE public.command_receipt(tenant_id uuid,actor_id uuid,command_id uuid,committed_version integer,result jsonb,created_at timestamptz,PRIMARY KEY(tenant_id,actor_id,command_id));
\ir proposed-event-timer-ledger.sql

CREATE FUNCTION pg_temp.fixture(t uuid,o uuid,b uuid,v integer,ask_at timestamptz,start_at timestamptz,cancelled boolean) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE a uuid:='10000000-0000-4000-8000-000000000099'; at_time timestamptz:=clock_timestamp();
 st text:=CASE WHEN cancelled THEN 'cancelled' ELSE 'scheduled' END; schedule jsonb; payload jsonb; receipt jsonb;
BEGIN
 schedule:=jsonb_build_object('startsAt',start_at,'requestOpensAt',ask_at,'confirmationClosesAt',start_at-interval '3 seconds',
   'publishAt',start_at-interval '2 seconds','requestClosesAt',start_at-interval '1 second',
   'driverOfferWindow',jsonb_build_object('opensAt',ask_at,'closesAt',start_at-interval '4 seconds'));
 payload:=jsonb_build_object('kind','one_off','occurrenceId',o,'occurrenceRevision',v,'inputVersion',v,'actorId',a,
   'invalidatePreviousRevision',CASE WHEN v>1 THEN v-1 ELSE NULL END);
 receipt:=jsonb_build_object('kind','one_off_event','family','committed','occurrenceId',o,'committedVersion',v,'inputVersion',v);
 IF NOT cancelled THEN payload:=payload||jsonb_build_object('schedule',schedule); receipt:=receipt||jsonb_build_object('tuple',schedule); END IF;
 INSERT INTO public.occurrence VALUES (t,o,v,st,'one_off') ON CONFLICT(tenant_id,occurrence_id) DO UPDATE SET revision=v,status=st;
 INSERT INTO public.one_off_event VALUES (t,o,'fixture','{}') ON CONFLICT DO NOTHING;
 INSERT INTO public.one_off_event_revision VALUES (t,o,v,st,a,at_time,'fixture','{}');
 INSERT INTO public.domain_outbox VALUES (t,b,b,CASE WHEN cancelled THEN 'calendar.event_cancel' WHEN v=1 THEN 'calendar.event_create' ELSE 'calendar.event_revise' END,payload,at_time);
 INSERT INTO public.command_receipt VALUES (t,a,b,v,receipt,at_time);
END $$;

-- Artificial waits inside the final writes exercise time passing AFTER the decision to insert/reserve.
-- nextval survives rollback of the delayed INSERT's subtransaction.
CREATE TEMP SEQUENCE timer_insert_entries START WITH 1 INCREMENT BY 1 CACHE 1;
CREATE FUNCTION pg_temp.delay_timer() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE entered_at timestamptz;
BEGIN
 IF NEW.occurrence_id::text=current_setting('test.timer_wait_occurrence',true) AND NEW.clock_id='rider_ask' THEN
   IF TG_OP='INSERT' THEN
     entered_at:=clock_timestamp();
     ASSERT entered_at<NEW.due_at,'targeted INSERT reached trigger too late to exercise the delay';
     PERFORM nextval('pg_temp.timer_insert_entries'::regclass);
     RAISE NOTICE 'rider_ask BEFORE INSERT entered at %, due %, occurrence %',entered_at,NEW.due_at,NEW.occurrence_id;
     PERFORM pg_sleep_until(NEW.due_at+interval '10 milliseconds');
   ELSIF NEW.state='reserved' THEN PERFORM pg_sleep_until(NEW.expires_at+interval '10 milliseconds'); END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER test_delay BEFORE INSERT OR UPDATE ON public.event_timer FOR EACH ROW EXECUTE FUNCTION pg_temp.delay_timer();

DO $$
DECLARE
 t uuid:='10000000-0000-4000-8000-000000000001'; o uuid:=gen_random_uuid(); other_o uuid:=gen_random_uuid();
 b uuid:=gen_random_uuid(); revised uuid:=gen_random_uuid(); cancelled uuid:=gen_random_uuid(); other_b uuid:=gen_random_uuid();
 ask_at timestamptz:=clock_timestamp()+interval '2 seconds'; start_at timestamptz:=ask_at+interval '8 seconds';
 first_claim timestamptz; refused boolean;
BEGIN
 PERFORM set_config('seats.tenant_id',t::text,true);
 PERFORM pg_temp.fixture(t,o,b,1,ask_at,start_at,false);
 PERFORM public.seats_event_timer_reconcile(t,b,o,1);
 PERFORM public.seats_event_timer_reconcile(t,b,o,1);
 ASSERT (SELECT count(*)=6 FROM public.event_timer WHERE occurrence_id=o),'duplicate reconcile or missing future keys';
 PERFORM pg_sleep_until(ask_at+interval '10 milliseconds');
 PERFORM public.seats_event_timer_reconcile(t,b,o,1);
 ASSERT (SELECT count(*)=6 FROM public.event_timer WHERE occurrence_id=o),'elapsed key lost on replay';
 ASSERT public.seats_event_timer_reserve(t,b,o,1,'rider_ask',ask_at,start_at)='reserved';
 SELECT reserved_at INTO STRICT first_claim FROM public.event_timer WHERE occurrence_id=o AND clock_id='rider_ask';
 ASSERT public.seats_event_timer_reserve(t,b,o,1,'rider_ask',ask_at,start_at)='already_reserved';
 ASSERT (SELECT reserved_at=first_claim FROM public.event_timer WHERE occurrence_id=o AND clock_id='rider_ask'),'claim changed on retry';

 -- A first delivery after its two opening clocks must omit them, not backfill.
 PERFORM pg_temp.fixture(t,other_o,other_b,1,ask_at,start_at,false);
 PERFORM public.seats_event_timer_reconcile(t,other_b,other_o,1);
 ASSERT (SELECT count(*)=4 AND bool_and(clock_id NOT IN ('driver_ask','rider_ask')) FROM public.event_timer WHERE occurrence_id=other_o);

 PERFORM pg_temp.fixture(t,o,revised,2,clock_timestamp()+interval '1 hour',start_at+interval '2 hours',false);
 PERFORM public.seats_event_timer_reconcile(t,revised,o,2);
 ASSERT (SELECT count(*)=5 FROM public.event_timer WHERE occurrence_id=o AND revision=1 AND state='superseded');
 ASSERT (SELECT count(*)=1 FROM public.event_timer WHERE occurrence_id=o AND revision=1 AND state='reserved');
 refused:=false;
 BEGIN PERFORM public.seats_event_timer_reconcile(t,b,o,1); EXCEPTION WHEN no_data_found THEN refused:=true; END;
 ASSERT refused,'stale revision accepted';
 refused:=false;
 BEGIN PERFORM public.seats_event_timer_reserve(t,b,o,1,'rider_ask',ask_at,start_at); EXCEPTION WHEN no_data_found THEN refused:=true; END;
 ASSERT refused,'stale job returned its historical claim as a current reservation';
 refused:=false;
 BEGIN PERFORM public.seats_event_timer_reconcile(t,other_b,o,2); EXCEPTION WHEN no_data_found THEN refused:=true; END;
 ASSERT refused,'foreign event source accepted';
 PERFORM pg_temp.fixture(t,o,cancelled,3,ask_at,start_at,true);
 PERFORM public.seats_event_timer_reconcile(t,cancelled,o,3);
 ASSERT NOT EXISTS(SELECT FROM public.event_timer WHERE occurrence_id=o AND state='pending');
 ASSERT (SELECT count(*)=4 FROM public.event_timer WHERE occurrence_id=other_o AND state='pending'),'another event changed';

 -- Distinguish a post-write rollback from an INSERT skipped before its trigger fired.
 ASSERT (SELECT NOT is_called FROM pg_temp.timer_insert_entries),'unexpected prior insert-delay trigger entry';
 o:=gen_random_uuid(); b:=gen_random_uuid(); ask_at:=clock_timestamp()+interval '1 second'; start_at:=ask_at+interval '9 seconds';
 PERFORM pg_temp.fixture(t,o,b,1,ask_at,start_at,false);
 PERFORM set_config('test.timer_wait_occurrence',o::text,true);
 PERFORM public.seats_event_timer_reconcile(t,b,o,1);
 ASSERT (SELECT is_called AND last_value=1 FROM pg_temp.timer_insert_entries),'targeted BEFORE INSERT must fire exactly once';
 ASSERT clock_timestamp()>=ask_at,'deadline not crossed after trigger wait';
 ASSERT NOT EXISTS(SELECT FROM public.event_timer WHERE occurrence_id=o AND clock_id='rider_ask'),'insert backdated after wait';
 RAISE NOTICE 'rider_ask absence verified at %, due %, occurrence %, trigger entries 1',clock_timestamp(),ask_at,o;

 -- A reservation initially due but delayed past expiry cannot commit.
 o:=gen_random_uuid(); b:=gen_random_uuid(); ask_at:=clock_timestamp()+interval '1 second'; start_at:=ask_at+interval '5 seconds';
 PERFORM pg_temp.fixture(t,o,b,1,ask_at,start_at,false);
 PERFORM public.seats_event_timer_reconcile(t,b,o,1);
 PERFORM pg_sleep_until(ask_at+interval '10 milliseconds');
 PERFORM set_config('test.timer_wait_occurrence',o::text,true);
 refused:=false;
 BEGIN PERFORM public.seats_event_timer_reserve(t,b,o,1,'rider_ask',ask_at,start_at);
 EXCEPTION WHEN raise_exception THEN IF SQLERRM <> 'timer reservation expired or unavailable' THEN RAISE; END IF; refused:=true; END;
 ASSERT refused,'expired claim survived wait';
 ASSERT (SELECT state='pending' AND reserved_at IS NULL FROM public.event_timer WHERE occurrence_id=o AND clock_id='rider_ask');
END $$;
ROLLBACK;
