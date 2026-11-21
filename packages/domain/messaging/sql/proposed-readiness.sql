-- D33 owned proposal ONLY. INT4 assigns/applies numbered migrations after shared review.
-- Requires canonical0004/0006 and the reviewed messaging/scheduled proposals.
-- D29 owns canonical membership/contact_point/text_consent monotonic revisions + mutation triggers;
-- adding defaults without atomic bumps/delete-reinsert nonreuse is insufficient.
CREATE SEQUENCE messaging_lease_revision_seq;
CREATE TABLE messaging_worker_lease (
  tenant_id uuid NOT NULL REFERENCES tenant (tenant_id),
  lease_id uuid NOT NULL,
  job_id uuid NOT NULL,
  occurrence_id uuid,
  purpose text NOT NULL CHECK (purpose IN ('messaging.dispatch','messaging.ingress','messaging.callback','messaging.reconcile','messaging.schedule')),
  holder_id text NOT NULL CHECK (btrim(holder_id) <> ''),
  lease_token_hash text NOT NULL CHECK(lease_token_hash ~ '^[0-9a-f]{64}$'),
  permitted_person_ids uuid[] NOT NULL,
  lease_until timestamptz NOT NULL,
  revoked_at timestamptz,
  revision bigint NOT NULL DEFAULT nextval('messaging_lease_revision_seq'),
  PRIMARY KEY (tenant_id, lease_id),
  UNIQUE (tenant_id, job_id, purpose),
  FOREIGN KEY (tenant_id, occurrence_id) REFERENCES occurrence (tenant_id, occurrence_id)
);
CREATE FUNCTION messaging_lease_next_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN NEW.revision := nextval('messaging_lease_revision_seq'); RETURN NEW; END $$;
CREATE TRIGGER messaging_lease_revision BEFORE UPDATE ON messaging_worker_lease
  FOR EACH ROW EXECUTE FUNCTION messaging_lease_next_revision();
ALTER TABLE messaging_worker_lease ENABLE ROW LEVEL SECURITY;
ALTER TABLE messaging_worker_lease FORCE ROW LEVEL SECURITY;
CREATE POLICY messaging_lease_worker ON messaging_worker_lease TO seats_worker USING (true) WITH CHECK (true);
CREATE POLICY messaging_lease_authorizer ON messaging_worker_lease FOR SELECT TO seats_authorizer USING (true);
GRANT SELECT, INSERT, UPDATE ON messaging_worker_lease TO seats_worker;
GRANT SELECT ON messaging_worker_lease TO seats_authorizer;
GRANT USAGE ON SEQUENCE messaging_lease_revision_seq TO seats_worker;

CREATE TABLE messaging_receiver (
  tenant_id uuid NOT NULL REFERENCES tenant (tenant_id),
  receiver_id uuid NOT NULL,
  receiver_key text NOT NULL UNIQUE,
  enabled boolean NOT NULL DEFAULT true,
  PRIMARY KEY (tenant_id, receiver_id)
);
CREATE TABLE messaging_prompt (
  tenant_id uuid NOT NULL,
  prompt_id uuid NOT NULL,
  person_id uuid NOT NULL,
  contact_revision bigint NOT NULL,
  occurrence_id uuid NOT NULL,
  revision bigint NOT NULL,
  kind text NOT NULL CHECK (kind IN ('driver_confirmation','rider_confirmation','insertion_offer')),
  context_digest text NOT NULL,
  command_intent text NOT NULL,
  offer_binding jsonb,
  issued_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  closed_at timestamptz,
  PRIMARY KEY (tenant_id,prompt_id),
  FOREIGN KEY (tenant_id,person_id) REFERENCES membership (tenant_id,person_id),
  FOREIGN KEY (tenant_id,occurrence_id) REFERENCES occurrence (tenant_id,occurrence_id),
  CHECK (expires_at > issued_at),
  CHECK ((kind='insertion_offer')=(offer_binding IS NOT NULL)),
  CHECK (offer_binding IS NULL OR jsonb_typeof(offer_binding)='object')
);
CREATE FUNCTION messaging_prompt_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (to_jsonb(NEW)-'closed_at') IS DISTINCT FROM (to_jsonb(OLD)-'closed_at')
    OR (OLD.closed_at IS NOT NULL AND NEW.closed_at IS DISTINCT FROM OLD.closed_at) THEN
    RAISE EXCEPTION 'original prompt is immutable; issue a new prompt';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER messaging_prompt_original BEFORE UPDATE ON messaging_prompt
  FOR EACH ROW EXECUTE FUNCTION messaging_prompt_immutable();
CREATE TABLE messaging_ingress (
  tenant_id uuid NOT NULL,
  inbound_id uuid NOT NULL,
  receiver_id uuid NOT NULL,
  provider_event_id text NOT NULL,
  adapter_kind text NOT NULL,
  sender_token text NOT NULL,
  sender_person_id uuid,
  sender_contact_id uuid,
  contact_revision bigint,
  body_digest text NOT NULL,
  received_at timestamptz NOT NULL,
  classification text NOT NULL CHECK (classification IN ('stop','start','help','yes','no','unresolved')),
  outcome text NOT NULL CHECK (outcome IN ('pending','suppressed','neutral_unknown','needs_human','processed')),
  prompt_snapshot jsonb NOT NULL CHECK(jsonb_typeof(prompt_snapshot)='array'),
  PRIMARY KEY (tenant_id,inbound_id),
  UNIQUE (tenant_id,receiver_id,provider_event_id),
  FOREIGN KEY (tenant_id,receiver_id) REFERENCES messaging_receiver (tenant_id,receiver_id)
);
CREATE TABLE messaging_accepted_intake (
  tenant_id uuid NOT NULL,
  inbound_id uuid NOT NULL,
  prompt_id uuid NOT NULL,
  prompt_revision bigint NOT NULL,
  command_id uuid NOT NULL,
  outbox_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  committed_version integer,
  receipt_family text NOT NULL DEFAULT 'foundation' CHECK(receipt_family IN ('foundation','late')),
  payload_digest text,
  committed_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id,inbound_id),
  UNIQUE (tenant_id,actor_id,command_id),
  FOREIGN KEY (tenant_id,inbound_id) REFERENCES messaging_ingress (tenant_id,inbound_id),
  FOREIGN KEY (tenant_id,prompt_id) REFERENCES messaging_prompt (tenant_id,prompt_id),
  FOREIGN KEY (tenant_id,actor_id,command_id) REFERENCES command_receipt (tenant_id,actor_id,command_id),
  FOREIGN KEY (tenant_id,outbox_id) REFERENCES domain_outbox (tenant_id,outbox_id),
  CHECK((receipt_family='foundation')=(committed_version IS NOT NULL)),
  CHECK(receipt_family<>'late' OR (payload_digest IS NOT NULL AND payload_digest ~ '^[0-9a-f]{64}$'))
);
-- Only outcome may change after receipt; original sender/clock/all prompts are evidence.
CREATE FUNCTION messaging_ingress_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (to_jsonb(NEW) - 'outcome') IS DISTINCT FROM (to_jsonb(OLD) - 'outcome') THEN
    RAISE EXCEPTION 'original ingress is immutable';
  END IF;
  IF OLD.outcome <> 'pending' OR NEW.outcome NOT IN ('pending','processed','needs_human','suppressed') THEN
    RAISE EXCEPTION 'invalid ingress outcome transition';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER messaging_ingress_original BEFORE UPDATE ON messaging_ingress
  FOR EACH ROW EXECUTE FUNCTION messaging_ingress_immutable();
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['messaging_receiver','messaging_prompt','messaging_ingress','messaging_accepted_intake'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',t);
    EXECUTE format('CREATE POLICY %I ON %I USING (tenant_id = NULLIF(current_setting(''seats.tenant_id'',true),'''')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting(''seats.tenant_id'',true),'''')::uuid)',t||'_tenant',t);
  END LOOP;
END $$;
GRANT SELECT ON messaging_receiver TO seats_app;
GRANT SELECT,INSERT,UPDATE ON messaging_prompt,messaging_ingress TO seats_app;
GRANT SELECT,INSERT ON messaging_accepted_intake TO seats_app; -- immutable history: no UPDATE/DELETE

ALTER TABLE message_intent ADD COLUMN source_outbox_id uuid;
ALTER TABLE message_intent ADD COLUMN plan_id uuid;
ALTER TABLE message_intent ADD COLUMN assignment_id uuid;
ALTER TABLE message_intent ADD CONSTRAINT message_intent_source_outbox_fk
  FOREIGN KEY (tenant_id,source_outbox_id) REFERENCES domain_outbox (tenant_id,outbox_id);
-- Plan/assignment composite FKs must point to D32's single adopted schema; no parallel plan tables.
ALTER TABLE messaging_sunday_action ADD COLUMN schedule_kind text NOT NULL DEFAULT 'sunday'
  CHECK (schedule_kind IN ('sunday','one_off'));
ALTER TABLE messaging_sunday_action ADD COLUMN expires_at timestamptz;
ALTER TABLE messaging_sunday_action ADD CONSTRAINT messaging_event_reminder_expiry
  CHECK(schedule_kind='sunday' OR expires_at IS NOT NULL);

-- Canonical job origin: job_id is an actual domain_outbox ID, not an arbitrary HTTP field.
-- Shared emitter must use intent = exact purpose, payload occurrenceId + server-resolved
-- permittedPersonIds. Bootstrap constructs these from actual publication/verified-ingress work.
ALTER TABLE messaging_worker_lease ADD CONSTRAINT messaging_worker_origin_fk
  FOREIGN KEY(tenant_id,job_id) REFERENCES domain_outbox(tenant_id,outbox_id);

-- Fixed-length hash comparison; raw token is never stored/returned/logged by this SQL function.
CREATE FUNCTION messaging_token_matches(stored text, supplied text) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE STRICT AS $$
DECLARE hashed text; difference integer := 0; position integer;
BEGIN
  IF length(stored)<>64 OR length(supplied)<16 OR length(supplied)>256 THEN RETURN false; END IF;
  hashed := encode(digest(supplied,'sha256'),'hex');
  FOR position IN 1..64 LOOP
    difference := difference | (ascii(substr(stored,position,1)) # ascii(substr(hashed,position,1)));
  END LOOP;
  RETURN difference=0;
END $$;
REVOKE ALL ON FUNCTION messaging_token_matches(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION messaging_token_matches(text,text) TO seats_worker;

-- Matches D29 current-worker-recipient.ts's exact eight positional arguments.
-- SECURITY INVOKER is deliberate: the member app role can never enter this function as worker.
CREATE FUNCTION seats_require_messaging_purpose(p_lease uuid,p_token text,p_holder text,p_tenant uuid,
  p_occurrence uuid,p_purpose text,p_person uuid,p_revision bigint)
RETURNS TABLE(tenant_id uuid,occurrence_id uuid,revocation_revision bigint,permitted_person_ids uuid[],
  job_id uuid,recipient_audience text,about_person_ids uuid[])
LANGUAGE plpgsql STRICT SECURITY INVOKER AS $$
DECLARE lease_row messaging_worker_lease%ROWTYPE; origin domain_outbox%ROWTYPE;
  notice record; linked record; subject record; subjects uuid[] := ARRAY[]::uuid[]; link_count integer := 0;
BEGIN
  IF current_user <> 'seats_worker' OR p_purpose<>'messaging.dispatch' THEN RETURN; END IF;
  -- REQUIRED D29 helper, SAME seats-current-authority-v1 mutex as every authority mutation.
  -- SECURITY INVOKER/session_user worker check; no context/tenant/person/job grant.
  -- Missing helper throws: outer transaction must roll back, never fall back to row locks first.
  IF public.seats_lock_worker_authority() IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'canonical worker authority synchronization unavailable';
  END IF;
  SELECT l.* INTO lease_row FROM messaging_worker_lease l
    WHERE l.tenant_id=p_tenant AND l.lease_id=p_lease FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  IF lease_row.occurrence_id IS DISTINCT FROM p_occurrence OR lease_row.holder_id<>p_holder
    OR lease_row.purpose<>p_purpose OR lease_row.revision<>p_revision OR lease_row.revoked_at IS NOT NULL
    OR lease_row.lease_until<=clock_timestamp() OR NOT(p_person=ANY(lease_row.permitted_person_ids))
    OR NOT messaging_token_matches(lease_row.lease_token_hash,p_token) THEN RETURN; END IF;
  PERFORM set_config('seats.tenant_id',p_tenant::text,true);
  SELECT b.* INTO origin FROM domain_outbox b WHERE b.tenant_id=p_tenant AND b.outbox_id=lease_row.job_id FOR SHARE;
  IF NOT FOUND THEN RETURN; END IF;
  IF origin.intent<>p_purpose OR (origin.payload->>'occurrenceId')::uuid IS DISTINCT FROM p_occurrence
    OR origin.payload->'permittedPersonIds' IS DISTINCT FROM to_jsonb(lease_row.permitted_person_ids)
    OR lease_row.permitted_person_ids IS DISTINCT FROM ARRAY[p_person]
    OR origin.payload->>'eventType' IS DISTINCT FROM 'dispatch.publication_notice'
    OR origin.payload->>'messagingPurpose' IS DISTINCT FROM p_purpose
    OR origin.payload->>'recipientKind' IS DISTINCT FROM 'member'
    OR origin.payload->>'outboxId' IS DISTINCT FROM lease_row.job_id::text
    OR origin.payload->>'tenantId' IS DISTINCT FROM p_tenant::text THEN RETURN; END IF;
  -- Recipient scope and about-subject scope are different authorities. Neither is
  -- supplied by the RPC caller. Resolve both through this exact stored source.
  SELECT n.*, p.plan_revision, q.occurrence_revision, q.previous_plan_revision,
      o.revision AS current_occurrence_revision, o.publication_revision AS current_plan_revision,o.status AS occurrence_status
    INTO notice FROM dispatch_publication_notice n
    JOIN dispatch_plan p ON p.tenant_id=n.tenant_id AND p.occurrence_id=n.occurrence_id AND p.plan_id=n.plan_id
    JOIN dispatch_proposal q ON q.tenant_id=p.tenant_id AND q.occurrence_id=p.occurrence_id AND q.proposal_id=p.proposal_id
    JOIN occurrence o ON o.tenant_id=n.tenant_id AND o.occurrence_id=n.occurrence_id
    WHERE n.tenant_id=p_tenant AND n.outbox_id=lease_row.job_id AND n.occurrence_id=p_occurrence
      AND n.recipient_person_id=p_person FOR SHARE OF n,p,q,o;
  IF NOT FOUND THEN RETURN; END IF;
  IF notice.recipient_audience NOT IN ('driver','requester')
    OR origin.payload->>'recipientAudience' IS DISTINCT FROM notice.recipient_audience
    OR origin.payload->>'recipientPersonId' IS DISTINCT FROM p_person::text
    OR origin.payload->>'planId' IS DISTINCT FROM notice.plan_id::text
    OR origin.payload->>'planRevision' IS DISTINCT FROM notice.plan_revision::text
    OR origin.payload->>'occurrenceRevision' IS DISTINCT FROM notice.occurrence_revision::text
    OR notice.current_plan_revision IS DISTINCT FROM notice.plan_revision
    OR notice.current_occurrence_revision IS DISTINCT FROM notice.occurrence_revision
    OR notice.previous_plan_revision+1 IS DISTINCT FROM notice.plan_revision
    OR (notice.occurrence_status IS DISTINCT FROM 'scheduled'
      AND NOT(notice.purpose='cancellation' AND notice.occurrence_status='cancelled')) THEN RETURN; END IF;
  IF NOT EXISTS(SELECT 1 FROM membership m WHERE m.tenant_id=p_tenant AND m.person_id=p_person
      AND 'member'=ANY(m.capabilities)) THEN RETURN; END IF;
  FOR linked IN SELECT l.*,a.active,r.driver_person_id FROM dispatch_notice_assignment l
    JOIN dispatch_assignment_leg a ON a.tenant_id=l.tenant_id AND a.assignment_id=l.assignment_id
      AND a.occurrence_id=p_occurrence AND a.route_id=l.route_id
    JOIN dispatch_route r ON r.tenant_id=a.tenant_id AND r.route_id=a.route_id
      AND r.occurrence_id=a.occurrence_id AND r.direction=a.direction AND r.plan_id=l.plan_id
    JOIN dispatch_plan p ON p.tenant_id=r.tenant_id AND p.occurrence_id=r.occurrence_id
      AND p.plan_id=r.plan_id AND p.plan_revision=l.plan_revision
    WHERE l.tenant_id=p_tenant AND l.source_outbox_id=lease_row.job_id FOR SHARE OF l,a,r,p LOOP
    link_count := link_count+1;
    IF linked.plan_revision>notice.plan_revision
      OR (linked.plan_revision=notice.plan_revision AND linked.plan_id<>notice.plan_id)
      OR (notice.purpose='assignment' AND (linked.active IS DISTINCT FROM true
        OR linked.plan_id<>notice.plan_id OR linked.plan_revision<>notice.plan_revision))
      OR (notice.recipient_audience='driver' AND linked.driver_person_id<>p_person) THEN RETURN; END IF;
  END LOOP;
  IF link_count=0 OR link_count<>(SELECT count(*) FROM dispatch_notice_assignment l
    WHERE l.tenant_id=p_tenant AND l.source_outbox_id=lease_row.job_id) THEN RETURN; END IF;
  FOR subject IN SELECT s.person_id FROM dispatch_notice_subject s
    WHERE s.tenant_id=p_tenant AND s.source_outbox_id=lease_row.job_id ORDER BY s.person_id FOR SHARE LOOP
    IF NOT EXISTS(SELECT 1 FROM dispatch_notice_assignment l JOIN dispatch_assignment_person a
      ON a.tenant_id=l.tenant_id AND a.assignment_id=l.assignment_id AND a.occurrence_id=p_occurrence
      WHERE l.tenant_id=p_tenant AND l.source_outbox_id=lease_row.job_id AND a.person_id=subject.person_id
        AND (notice.purpose<>'assignment' OR a.active=true)) THEN RETURN; END IF;
    subjects := array_append(subjects,subject.person_id);
  END LOOP;
  IF cardinality(subjects)=0 OR jsonb_typeof(origin.payload->'aboutPersonIds') IS DISTINCT FROM 'array' THEN RETURN; END IF;
  IF subjects IS DISTINCT FROM (SELECT array_agg(value::uuid ORDER BY value::uuid)
    FROM jsonb_array_elements_text(origin.payload->'aboutPersonIds')) THEN RETURN; END IF;
  IF notice.recipient_audience='driver' AND EXISTS(
    SELECT 1 FROM dispatch_notice_assignment l JOIN dispatch_assignment_person a
      ON a.tenant_id=l.tenant_id AND a.assignment_id=l.assignment_id AND a.occurrence_id=p_occurrence
    WHERE l.tenant_id=p_tenant AND l.source_outbox_id=lease_row.job_id
      AND (notice.purpose<>'assignment' OR a.active=true) AND NOT(a.person_id=ANY(subjects))) THEN RETURN; END IF;
  -- Requester household/guardian eligibility and all consent/contact epochs are
  -- re-read by the canonical recipient reader in this same synchronized Tx.
  -- Driver subject completeness is additionally checked in the origin adapter.
  IF lease_row.lease_until<=clock_timestamp() THEN RETURN; END IF;
  RETURN QUERY SELECT lease_row.tenant_id,lease_row.occurrence_id,lease_row.revision,lease_row.permitted_person_ids,
    lease_row.job_id,notice.recipient_audience,subjects;
END $$;
REVOKE ALL ON FUNCTION seats_require_messaging_purpose(uuid,text,text,uuid,uuid,text,uuid,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION seats_require_messaging_purpose(uuid,text,text,uuid,uuid,text,uuid,bigint) TO seats_worker;
-- Foundation0002 intentionally already permits cross-tenant outbox RELAY reads for seats_worker.
-- This narrow verifier still filters exact tenant+job and never infers authorization from relay access.
-- Lease table worker policy is operational, resolving exact lease ID before setting tenant context.
GRANT SELECT ON domain_outbox TO seats_worker;

-- Single canonical ward application-message switch; no copy/mirror of legacy placeholder facts.
-- Missing row denies ALL application texts (including app OTP); carrier confirmations are external.
CREATE SEQUENCE messaging_policy_revision_seq;
CREATE TABLE ward_messaging_policy (
  tenant_id uuid PRIMARY KEY REFERENCES tenant(tenant_id),
  stop_all boolean NOT NULL,
  revision bigint NOT NULL DEFAULT nextval('messaging_policy_revision_seq'),
  changed_by uuid NOT NULL REFERENCES person(person_id),
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE ward_messaging_policy_event (
  tenant_id uuid NOT NULL REFERENCES tenant(tenant_id),event_id uuid NOT NULL,revision bigint NOT NULL,
  stop_all boolean NOT NULL,actor_id uuid NOT NULL REFERENCES person(person_id),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),PRIMARY KEY(tenant_id,event_id)
);
ALTER TABLE ward_messaging_policy ENABLE ROW LEVEL SECURITY;
ALTER TABLE ward_messaging_policy FORCE ROW LEVEL SECURITY;
ALTER TABLE ward_messaging_policy_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE ward_messaging_policy_event FORCE ROW LEVEL SECURITY;
CREATE POLICY ward_messaging_policy_tenant ON ward_messaging_policy
  USING(tenant_id=NULLIF(current_setting('seats.tenant_id',true),'')::uuid)
  WITH CHECK(tenant_id=NULLIF(current_setting('seats.tenant_id',true),'')::uuid);
CREATE POLICY ward_messaging_policy_event_tenant ON ward_messaging_policy_event
  USING(tenant_id=NULLIF(current_setting('seats.tenant_id',true),'')::uuid)
  WITH CHECK(tenant_id=NULLIF(current_setting('seats.tenant_id',true),'')::uuid);
GRANT SELECT,INSERT,UPDATE ON ward_messaging_policy TO seats_app;
GRANT SELECT,INSERT ON ward_messaging_policy_event TO seats_app;
GRANT USAGE ON SEQUENCE messaging_policy_revision_seq TO seats_app;

-- Explicit worker composition privileges; FORCE tenant policies above remain in force.
-- UPDATE is required even for SELECT FOR UPDATE. Canonical people/consent/current-authority
-- grants and mutation-lock protocol remain D29/INT4-owned and are REQUIRED before execution.
GRANT SELECT,INSERT,UPDATE ON message_intent,delivery_attempt,provider_event,messaging_exception,
  messaging_sunday_action,messaging_prompt,messaging_ingress,text_suppression,text_consent_event TO seats_worker;
GRANT SELECT,INSERT ON messaging_accepted_intake TO seats_worker;
GRANT SELECT ON messaging_receiver,ward_messaging_policy TO seats_worker;
GRANT SELECT ON tenant TO seats_worker;

-- Narrow row-lock functions. Worker CANNOT update receiver activation or ward policy directly.
-- Central adoption must create this dedicated NOLOGIN owner without granting its membership to
-- app/worker roles. Its UPDATE privilege exists solely behind the read/lock function bodies below.
DO $$ BEGIN
  IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='seats_messaging_lock_reader') THEN
    CREATE ROLE seats_messaging_lock_reader NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END $$;
GRANT USAGE ON SCHEMA public TO seats_messaging_lock_reader;
GRANT SELECT,UPDATE(stop_all) ON ward_messaging_policy TO seats_messaging_lock_reader;
GRANT SELECT,UPDATE(enabled) ON messaging_receiver TO seats_messaging_lock_reader;
CREATE FUNCTION seats_lock_messaging_policy(p_tenant uuid) RETURNS boolean
LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE stopped boolean;
BEGIN
  IF session_user<>'seats_worker' OR NULLIF(current_setting('seats.tenant_id',true),'')::uuid IS DISTINCT FROM p_tenant THEN
    RAISE EXCEPTION 'worker policy scope unavailable';
  END IF;
  SELECT stop_all INTO stopped FROM public.ward_messaging_policy WHERE tenant_id=p_tenant FOR UPDATE;
  RETURN coalesce(stopped,true);
END $$;
ALTER FUNCTION seats_lock_messaging_policy(uuid) OWNER TO seats_messaging_lock_reader;
REVOKE ALL ON FUNCTION seats_lock_messaging_policy(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION seats_lock_messaging_policy(uuid) TO seats_worker;
CREATE FUNCTION seats_lock_messaging_receiver(p_tenant uuid,p_key text) RETURNS TABLE(receiver_id uuid)
LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  IF session_user<>'seats_worker' OR NULLIF(current_setting('seats.tenant_id',true),'')::uuid IS DISTINCT FROM p_tenant THEN
    RAISE EXCEPTION 'worker receiver scope unavailable';
  END IF;
  RETURN QUERY SELECT r.receiver_id FROM public.messaging_receiver r
    WHERE r.tenant_id=p_tenant AND r.receiver_key=p_key AND r.enabled FOR UPDATE;
END $$;
ALTER FUNCTION seats_lock_messaging_receiver(uuid,text) OWNER TO seats_messaging_lock_reader;
REVOKE ALL ON FUNCTION seats_lock_messaging_receiver(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION seats_lock_messaging_receiver(uuid,text) TO seats_worker;
