-- Record event edits atomically with their invalidation fence and retire stale publication notices.
-- The application receives readback only. Trigger functions have no direct application RPC.
DO $guard$
DECLARE owner_role record;
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname='seats_event_fence') THEN
    CREATE ROLE seats_event_fence NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  SELECT * INTO STRICT owner_role FROM pg_catalog.pg_roles WHERE rolname='seats_event_fence';
  IF owner_role.rolcanlogin OR owner_role.rolinherit OR owner_role.rolsuper OR owner_role.rolcreatedb
     OR owner_role.rolcreaterole OR owner_role.rolreplication OR owner_role.rolbypassrls
     OR EXISTS (SELECT FROM pg_catalog.pg_auth_members WHERE roleid=owner_role.oid OR member=owner_role.oid)
  THEN RAISE EXCEPTION 'unexpected event fence owner state'; END IF;
END;
$guard$;
CREATE TABLE public.event_revision_fence (
  tenant_id uuid NOT NULL, occurrence_id uuid NOT NULL, revision integer NOT NULL,
  previous_revision integer NOT NULL CHECK (previous_revision >= 1 AND revision=previous_revision+1),
  input_version integer NOT NULL CHECK (input_version>0),
  actor_id uuid NOT NULL, status text NOT NULL CHECK(status IN ('scheduled','cancelled')),
  PRIMARY KEY(tenant_id,occurrence_id,revision),
  FOREIGN KEY(tenant_id,occurrence_id) REFERENCES public.one_off_event(tenant_id,occurrence_id)
);
CREATE TABLE public.event_revision_notice_hold (
  tenant_id uuid NOT NULL, outbox_id uuid NOT NULL, occurrence_id uuid NOT NULL, revision integer NOT NULL,
  PRIMARY KEY(tenant_id,outbox_id),
  FOREIGN KEY(tenant_id,outbox_id) REFERENCES public.dispatch_publication_notice(tenant_id,outbox_id),
  FOREIGN KEY(tenant_id,occurrence_id,revision) REFERENCES public.event_revision_fence(tenant_id,occurrence_id,revision)
);
ALTER TABLE public.event_revision_fence ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.event_revision_fence FORCE ROW LEVEL SECURITY;
ALTER TABLE public.event_revision_notice_hold ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.event_revision_notice_hold FORCE ROW LEVEL SECURITY;
CREATE POLICY fence_tenant ON public.event_revision_fence
 USING (tenant_id=nullif(current_setting('seats.tenant_id',true),'')::uuid);
CREATE POLICY hold_tenant ON public.event_revision_notice_hold
 USING (tenant_id=nullif(current_setting('seats.tenant_id',true),'')::uuid);
GRANT USAGE ON SCHEMA public TO seats_event_fence;
GRANT SELECT, INSERT ON public.event_revision_fence,public.event_revision_notice_hold TO seats_event_fence;
GRANT SELECT ON public.event_revision_fence TO seats_app;
-- Only the existing private worker authority entry points need exact hold lookup.
GRANT SELECT ON public.event_revision_notice_hold TO seats_publication_worker;
GRANT SELECT(tenant_id,occurrence_id,kind), UPDATE(tenant_id) ON public.occurrence TO seats_event_fence;
GRANT SELECT(tenant_id,occurrence_id,plan_id,outbox_id,occurrence_revision) ON public.dispatch_publication_notice TO seats_event_fence;
GRANT SELECT(tenant_id,occurrence_id,plan_id,proposal_id) ON public.dispatch_plan TO seats_event_fence;
GRANT SELECT(tenant_id,occurrence_id,proposal_id,occurrence_revision,input_version) ON public.dispatch_proposal TO seats_event_fence;
GRANT SELECT(tenant_id,outbox_id,intent,payload) ON public.domain_outbox TO seats_event_fence;
GRANT SELECT(tenant_id,source_outbox_id,state), UPDATE(state) ON public.message_intent TO seats_event_fence;
CREATE POLICY event_intent_read ON public.message_intent FOR SELECT TO seats_event_fence
 USING (tenant_id=nullif(current_setting('seats.tenant_id',true),'')::uuid);
CREATE POLICY event_intent_retire ON public.message_intent FOR UPDATE TO seats_event_fence
 USING (tenant_id=nullif(current_setting('seats.tenant_id',true),'')::uuid AND state IN ('pending','held_quiet'))
 WITH CHECK (tenant_id=nullif(current_setting('seats.tenant_id',true),'')::uuid AND state='superseded');

CREATE FUNCTION public.seats_record_event_revision_fence() RETURNS trigger
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE actor uuid := nullif(current_setting('seats.actor_id',true),'')::uuid;
BEGIN
 -- Refresh after any earlier worker releases its occurrence lock; a fixed transaction
 -- snapshot could miss an intent committed while the event writer waited.
 IF current_setting('transaction_isolation') <> 'read committed'
 THEN RAISE EXCEPTION 'event revision requires read committed'; END IF;
 IF TG_RELID <> 'public.occurrence'::regclass OR TG_OP <> 'UPDATE'
    OR OLD.tenant_id IS DISTINCT FROM nullif(current_setting('seats.tenant_id',true),'')::uuid
    OR actor IS NULL OR (NEW.tenant_id,NEW.occurrence_id,NEW.kind) IS DISTINCT FROM
       (OLD.tenant_id,OLD.occurrence_id,OLD.kind) OR OLD.kind <> 'one_off'
    OR OLD.status <> 'scheduled' OR NEW.revision <> OLD.revision+1 OR NEW.input_version <> OLD.input_version+1
 THEN RAISE EXCEPTION 'invalid event revision transition'; END IF;
 -- Event command holds canonical authority and occurrence FOR UPDATE before this input lock.
 PERFORM pg_advisory_xact_lock(hashtextextended('seats:occ-input:'||NEW.tenant_id::text||':'||NEW.occurrence_id::text,0));
 IF EXISTS (SELECT FROM public.dispatch_proposal q WHERE q.tenant_id=NEW.tenant_id
     AND q.occurrence_id=NEW.occurrence_id AND (q.occurrence_revision>OLD.revision OR q.input_version>=NEW.input_version))
 THEN RAISE EXCEPTION 'unexpected proposal revision'; END IF;
 -- Immutable proposals remain for plan/history FKs. Publication checks BOTH versions under the occurrence lock.
 INSERT INTO public.event_revision_fence VALUES
   (NEW.tenant_id,NEW.occurrence_id,NEW.revision,OLD.revision,NEW.input_version,actor,NEW.status);
 -- Refuse incomplete or mismatched lineage rather than retaining an unheld source.
 IF EXISTS (
   SELECT FROM public.dispatch_publication_notice n
   LEFT JOIN public.dispatch_plan p USING (tenant_id,occurrence_id,plan_id)
   LEFT JOIN public.dispatch_proposal q USING (tenant_id,occurrence_id,proposal_id)
   LEFT JOIN public.domain_outbox b ON b.tenant_id=n.tenant_id AND b.outbox_id=n.outbox_id
   WHERE n.tenant_id=NEW.tenant_id AND n.occurrence_id=NEW.occurrence_id AND (
     q.occurrence_revision IS NULL OR n.occurrence_revision IS DISTINCT FROM q.occurrence_revision
     OR q.occurrence_revision>OLD.revision OR b.intent IS DISTINCT FROM 'messaging.dispatch'
     OR b.payload->>'eventType' IS DISTINCT FROM 'dispatch.publication_notice'
     OR b.payload->>'outboxId' IS DISTINCT FROM n.outbox_id::text
     OR b.payload->>'tenantId' IS DISTINCT FROM n.tenant_id::text
     OR b.payload->>'occurrenceId' IS DISTINCT FROM n.occurrence_id::text
     OR b.payload->>'planId' IS DISTINCT FROM n.plan_id::text
     OR b.payload->>'occurrenceRevision' IS DISTINCT FROM n.occurrence_revision::text))
 THEN RAISE EXCEPTION 'event publication source unavailable'; END IF;
 INSERT INTO public.event_revision_notice_hold(tenant_id,outbox_id,occurrence_id,revision)
   SELECT n.tenant_id,n.outbox_id,n.occurrence_id,NEW.revision FROM public.dispatch_publication_notice n
   WHERE n.tenant_id=NEW.tenant_id AND n.occurrence_id=NEW.occurrence_id
   ORDER BY n.outbox_id ON CONFLICT (tenant_id,outbox_id) DO NOTHING;
 UPDATE public.message_intent i SET state='superseded'
 FROM public.event_revision_notice_hold h
 WHERE h.tenant_id=NEW.tenant_id AND h.occurrence_id=NEW.occurrence_id
   AND i.tenant_id=h.tenant_id AND i.source_outbox_id=h.outbox_id AND i.state IN ('pending','held_quiet');
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.seats_record_event_revision_fence() FROM PUBLIC;
ALTER FUNCTION public.seats_record_event_revision_fence() OWNER TO seats_event_fence;
CREATE TRIGGER event_revision_fence AFTER UPDATE OF revision ON public.occurrence
 FOR EACH ROW WHEN (OLD.kind='one_off' AND OLD.revision IS DISTINCT FROM NEW.revision)
 EXECUTE FUNCTION public.seats_record_event_revision_fence();

-- Prevent an old immutable source from creating fresh work or entering submission after the event edit.
-- The trigger is a final backstop. Normal claim/finalize must acquire authority, occurrence and
-- input locks before locking an intent; a deadlock/serialization failure aborts the entire transaction.
CREATE FUNCTION public.seats_guard_event_notice_claim() RETURNS trigger
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE source_occurrence uuid; occurrence_kind text;
BEGIN
 IF TG_RELID <> 'public.message_intent'::regclass THEN RAISE EXCEPTION 'unexpected event guard target'; END IF;
 IF NEW.tenant_id IS DISTINCT FROM nullif(current_setting('seats.tenant_id',true),'')::uuid
 THEN RAISE EXCEPTION 'notice tenant unavailable'; END IF;
 IF TG_OP='UPDATE' THEN
   IF (OLD.tenant_id,OLD.source_outbox_id,OLD.occurrence_id,OLD.plan_id,OLD.recipient_person_id)
      IS DISTINCT FROM (NEW.tenant_id,NEW.source_outbox_id,NEW.occurrence_id,NEW.plan_id,NEW.recipient_person_id)
   THEN RAISE EXCEPTION 'notice lineage changed'; END IF;
   -- A reserved submission may still record its outcome or renew its own lease.
   IF OLD.state='submitting' AND NEW.state='submitting' THEN RETURN NEW; END IF;
 END IF;
 SELECT n.occurrence_id INTO source_occurrence FROM public.dispatch_publication_notice n
 WHERE n.tenant_id=NEW.tenant_id AND n.outbox_id=NEW.source_outbox_id;
 IF NOT FOUND THEN RETURN NEW; END IF;
 IF source_occurrence IS DISTINCT FROM NEW.occurrence_id THEN RAISE EXCEPTION 'notice occurrence mismatch'; END IF;
 SELECT o.kind INTO STRICT occurrence_kind FROM public.occurrence o WHERE o.tenant_id=NEW.tenant_id
   AND o.occurrence_id=source_occurrence FOR SHARE;
 IF occurrence_kind='one_off' AND EXISTS (SELECT FROM public.event_revision_notice_hold h
   WHERE h.tenant_id=NEW.tenant_id AND h.outbox_id=NEW.source_outbox_id)
 THEN RAISE EXCEPTION 'publication notice superseded'; END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.seats_guard_event_notice_claim() FROM PUBLIC;
ALTER FUNCTION public.seats_guard_event_notice_claim() OWNER TO seats_event_fence;
CREATE TRIGGER event_notice_claim BEFORE INSERT OR UPDATE ON public.message_intent
 FOR EACH ROW WHEN (NEW.state IN ('pending','held_quiet','submitting'))
 EXECUTE FUNCTION public.seats_guard_event_notice_claim();
