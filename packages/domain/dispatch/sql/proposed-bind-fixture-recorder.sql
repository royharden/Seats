-- INT-only psql template inside the admitted target's migration transaction.
-- Bind recorder and ward explicitly. Any error requires rollback.
SELECT set_config('seats.fixture_recorder', :'recorder', true),
       set_config('seats.tenant_id', :'ward'::uuid::text, true);
DO $$
DECLARE who name := current_setting('seats.fixture_recorder');
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname=who AND rolcanlogin
      AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls))
    OR who IN ('seats_app','seats_worker','seats_publication_worker',session_user,current_user)
    THEN RAISE EXCEPTION 'invalid fixture recorder'; END IF;
  INSERT INTO public.dispatch_fixture_recorder_scope(recorder,tenant_id)
    VALUES (who,current_setting('seats.tenant_id')::uuid);
  EXECUTE format('GRANT SELECT ON public.dispatch_fixture_recorder_epoch TO %I',who);
  EXECUTE format('GRANT INSERT ON public.dispatch_fixture_pair_witness TO %I',who);
  IF NOT has_schema_privilege(who,'public','USAGE')
    OR NOT has_table_privilege(who,'public.dispatch_fixture_recorder_epoch','SELECT')
    OR NOT has_table_privilege(who,'public.dispatch_fixture_pair_witness','INSERT')
    OR has_any_column_privilege(who,'public.dispatch_fixture_graph_epoch','SELECT,INSERT,UPDATE')
    OR has_any_column_privilege(who,'public.dispatch_fixture_recorder_scope','SELECT,INSERT,UPDATE')
    OR has_any_column_privilege(who,'public.dispatch_first_sunday_coverage','INSERT,UPDATE')
    OR has_table_privilege(who,'public.dispatch_fixture_recorder_scope','DELETE,TRUNCATE')
    OR has_table_privilege(who,'public.dispatch_fixture_graph_epoch','DELETE,TRUNCATE')
    OR has_table_privilege(who,'public.dispatch_fixture_pair_witness','UPDATE,DELETE,TRUNCATE')
    OR has_function_privilege(who,'public.provision_first_sunday_fixture_pair(uuid,uuid,uuid,bigint,text,text,integer,text)','EXECUTE')
    THEN RAISE EXCEPTION 'fixture recorder privileges unavailable'; END IF;
END $$;
