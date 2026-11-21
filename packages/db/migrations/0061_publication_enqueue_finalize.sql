-- RD-4 (Pair 4 range 0060-0069). Promoted from
-- packages/domain/messaging/sql/proposed-publication-enqueue-finalize.sql. Requires 0060.
-- The native v3 decision verifier is still unbound. The finalizer's SQLSTATE 55000 stop
-- before any intent/receipt write is kept for every database that is not admitted as a
-- local/test mock-delivery database (see seats_local_mock_delivery_admitted below).
-- Two changes from the proposal, nothing else:
--   1. the pre-write stop is conditional on that admission;
--   2. seats_publication_revision_open tolerates an absent event_revision_notice_hold
--      table (owned by the calendar/event flow, RD-5 range 0070+) and applies the hold
--      fence as soon as that table exists.
-- This file grants the login nothing; 0062 holds the grants.
-- Inputs: 0014 source/lease, 0017 origin, 0019 storage, preparation r2
-- 830D2306DB102A7B3D88C7F537D4DA98622F19A91C00B2A63932B5B098D422A8,
-- DL4 event fence r1 3CCB07E372B6BF1623006D5B8AADF555DC77179368258873465BEC2C3B95A9E1.
-- All cooperating paths lock authority, occurrence, then occurrence inputs
-- (0014), before the lease, reservation, intent or attempt.

-- Admission marker for local/test mock delivery. The marker is a NOLOGIN role that only
-- the migration runner creates, and only when it is started with SEATS_ENV=local or test
-- (packages/db/src/migrate.ts). seats_app and seats_worker are NOCREATEROLE (guarded in
-- 0014), so a login cannot admit itself. Absent marker = production behaviour = refusal.
CREATE FUNCTION public.seats_local_mock_delivery_admitted()
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $admit$
  SELECT EXISTS (SELECT FROM pg_catalog.pg_roles r WHERE r.rolname='seats_local_mock_delivery'
    AND NOT r.rolcanlogin AND NOT r.rolsuper AND NOT r.rolbypassrls AND NOT r.rolcreaterole);
$admit$;
ALTER FUNCTION public.seats_local_mock_delivery_admitted() OWNER TO seats_publication_worker;
REVOKE ALL ON FUNCTION public.seats_local_mock_delivery_admitted() FROM PUBLIC,seats_app,seats_worker;

-- PL/pgSQL plans each statement on first execution, so the second statement may name a
-- relation that a later range creates. Until then only the revision fence applies.
CREATE FUNCTION public.seats_publication_revision_open(p_tenant uuid, p_source uuid)
RETURNS boolean LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp AS $body$
BEGIN
  IF to_regclass('public.event_revision_notice_hold') IS NULL THEN
    RETURN EXISTS (
      SELECT FROM public.dispatch_publication_notice n
      JOIN public.occurrence o ON o.tenant_id=n.tenant_id AND o.occurrence_id=n.occurrence_id
      WHERE n.tenant_id=p_tenant AND n.outbox_id=p_source AND n.occurrence_revision=o.revision);
  END IF;
  RETURN EXISTS (
    SELECT FROM public.dispatch_publication_notice n
    JOIN public.occurrence o ON o.tenant_id=n.tenant_id AND o.occurrence_id=n.occurrence_id
    WHERE n.tenant_id=p_tenant AND n.outbox_id=p_source AND n.occurrence_revision=o.revision
      AND NOT EXISTS (SELECT FROM public.event_revision_notice_hold h
                      WHERE h.tenant_id=n.tenant_id AND h.outbox_id=n.outbox_id)
  );
END;
$body$;
ALTER FUNCTION public.seats_publication_revision_open(uuid,uuid) OWNER TO seats_publication_worker;
REVOKE ALL ON FUNCTION public.seats_publication_revision_open(uuid,uuid) FROM PUBLIC,seats_app,seats_worker;

-- 0014's relaxed historical-source check remains useful for evidence lookups.
-- BEFORE INSERT also runs on a conflicting INSERT. A stale/held source,
-- fresh or previously reserved, stops here before ON CONFLICT. Its prior
-- outcome remains unresolved; an exception is never evidence of non-delivery.
CREATE FUNCTION public.seats_fence_enqueue_reservation() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $body$
DECLARE scope jsonb;
BEGIN
  scope := public.seats_publication_worker_source(NEW.tenant_id,NEW.source_outbox_id);
  IF scope IS NULL OR scope->>'fingerprint' IS DISTINCT FROM NEW.source_fingerprint
     OR NOT public.seats_publication_revision_open(NEW.tenant_id,NEW.source_outbox_id) THEN
    RAISE EXCEPTION 'Publication revision unavailable; retain for reconciliation' USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END;
$body$;
ALTER FUNCTION public.seats_fence_enqueue_reservation() OWNER TO seats_publication_worker;
REVOKE ALL ON FUNCTION public.seats_fence_enqueue_reservation() FROM PUBLIC,seats_app,seats_worker;
CREATE TRIGGER publication_enqueue_revision BEFORE INSERT ON public.publication_enqueue_reservation
FOR EACH ROW EXECUTE FUNCTION public.seats_fence_enqueue_reservation();

-- The 0014 claim writes this source snapshot on insert and on lease renewal.
-- Leave revocation and historical attempt readback outside the write trigger.
CREATE FUNCTION public.seats_fence_publication_lease_claim() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $body$
DECLARE scope jsonb;
BEGIN
  scope := public.seats_publication_worker_source(NEW.tenant_id,NEW.job_id);
  IF scope IS NULL OR scope->>'fingerprint' IS DISTINCT FROM NEW.source_fingerprint
     OR NOT public.seats_publication_revision_open(NEW.tenant_id,NEW.job_id) THEN
    RAISE EXCEPTION 'Publication claim revision unavailable';
  END IF;
  RETURN NEW;
END;
$body$;
ALTER FUNCTION public.seats_fence_publication_lease_claim() OWNER TO seats_publication_worker;
REVOKE ALL ON FUNCTION public.seats_fence_publication_lease_claim() FROM PUBLIC,seats_app,seats_worker;
CREATE TRIGGER publication_lease_revision BEFORE INSERT OR UPDATE OF lease_token_hash,lease_until,holder_id
ON public.messaging_worker_lease FOR EACH ROW
WHEN (NEW.purpose='messaging.dispatch' AND NEW.recipient_audience IN ('driver','requester') AND NEW.revoked_at IS NULL)
EXECUTE FUNCTION public.seats_fence_publication_lease_claim();

-- A receipt joins one preparation to the intent inserted in its finalizing Tx.
-- A matching legacy intent without that receipt is a reconciliation case.
CREATE UNIQUE INDEX publication_intent_source_identity ON public.message_intent(tenant_id,source_outbox_id);
CREATE UNIQUE INDEX publication_intent_business_identity ON public.message_intent(tenant_id,logical_key);
CREATE TABLE public.publication_enqueue_receipt (
  tenant_id uuid NOT NULL, attempt_id uuid NOT NULL, intent_id uuid NOT NULL,
  PRIMARY KEY (tenant_id,attempt_id), UNIQUE (tenant_id,intent_id),
  FOREIGN KEY (tenant_id,attempt_id) REFERENCES public.publication_enqueue_reservation(tenant_id,attempt_id),
  FOREIGN KEY (tenant_id,intent_id) REFERENCES public.message_intent(tenant_id,intent_id)
);
ALTER TABLE public.publication_enqueue_receipt ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.publication_enqueue_receipt FORCE ROW LEVEL SECURITY;
CREATE POLICY receipt_worker_tenant ON public.publication_enqueue_receipt TO seats_publication_worker
  USING (tenant_id=nullif(current_setting('seats.tenant_id',true),'')::uuid)
  WITH CHECK (tenant_id=nullif(current_setting('seats.tenant_id',true),'')::uuid);
REVOKE ALL ON public.publication_enqueue_receipt FROM PUBLIC,seats_app,seats_worker;
GRANT SELECT,INSERT ON public.publication_enqueue_receipt TO seats_publication_worker;
CREATE POLICY finalized_intent_insert ON public.message_intent FOR INSERT TO seats_publication_worker
  WITH CHECK (tenant_id=nullif(current_setting('seats.tenant_id',true),'')::uuid);
CREATE POLICY finalized_intent_read ON public.message_intent FOR SELECT TO seats_publication_worker
  USING (tenant_id=nullif(current_setting('seats.tenant_id',true),'')::uuid);
GRANT INSERT ON public.message_intent TO seats_publication_worker;
GRANT SELECT(tenant_id,intent_id,state,source_outbox_id,logical_key) ON public.message_intent TO seats_publication_worker;

-- Proposed readback for separately admitted reconciliation. Never call prepare
-- again to learn an outcome: its current-source conflict result is
-- reconcile_required and the worker stops before finalize. A reconciler must
-- already know the ORIGINAL source/attempt/holder; the queue's new attempt ID
-- is not a replacement. No login grant or worker mount in this edition.
CREATE FUNCTION public.seats_lookup_publication_enqueue_receipt(p_source uuid,p_attempt uuid,p_holder text)
RETURNS TABLE(confirmed_intent_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $lookup$
DECLARE scope jsonb; source_tenant uuid;
BEGIN
  -- 0014 authenticates the actual login, fixes tenant from the locked source
  -- and holds the occurrence/authority locks. These reads do not mutate durable data.
  scope := public.seats_publication_worker_source(NULL,p_source);
  source_tenant := (scope->>'tenant')::uuid;
  IF source_tenant IS NULL OR (scope->>'source')::uuid IS DISTINCT FROM p_source
     OR NOT public.seats_publication_revision_open(source_tenant,p_source) THEN
    RAISE EXCEPTION 'Historical source lookup held for reconciliation' USING ERRCODE='55000';
  END IF;
  RETURN QUERY SELECT i.intent_id FROM public.publication_enqueue_reservation r
    JOIN public.publication_enqueue_receipt c ON c.tenant_id=r.tenant_id AND c.attempt_id=r.attempt_id
    JOIN public.message_intent i ON i.tenant_id=c.tenant_id AND i.intent_id=c.intent_id
    WHERE r.tenant_id=source_tenant AND r.source_outbox_id=p_source AND r.attempt_id=p_attempt
      AND r.holder_id COLLATE "C"=p_holder AND r.source_fingerprint=scope->>'fingerprint'
      AND i.source_outbox_id=r.source_outbox_id;
  -- Zero rows stays unknown. One row confirms the local enqueue only.
  -- Neither result authorizes submitting a message or changing an attempt.
END;
$lookup$;
ALTER FUNCTION public.seats_lookup_publication_enqueue_receipt(uuid,uuid,text) OWNER TO seats_publication_worker;
REVOKE ALL ON FUNCTION public.seats_lookup_publication_enqueue_receipt(uuid,uuid,text) FROM PUBLIC,seats_app,seats_worker;

-- Entry for the publication worker's reconcile_required branch only. The
-- original attempt comes from prepare's stored row. The original holder and
-- fingerprint stay inside the database. Receiving a queue UUID confers no grant.
CREATE FUNCTION public.seats_read_reserved_enqueue_receipt(p_source uuid,p_original_attempt uuid)
RETURNS TABLE(confirmed_intent_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $custody$
DECLARE scope jsonb; original_holder text;
BEGIN
  scope := public.seats_publication_worker_source(NULL,p_source);
  IF scope IS NULL OR (scope->>'source')::uuid IS DISTINCT FROM p_source THEN RETURN; END IF;
  IF NOT public.seats_publication_revision_open((scope->>'tenant')::uuid,p_source) THEN RETURN; END IF;
  SELECT r.holder_id INTO original_holder FROM public.publication_enqueue_reservation r
    WHERE r.tenant_id=(scope->>'tenant')::uuid AND r.source_outbox_id=p_source
      AND r.attempt_id=p_original_attempt AND r.source_fingerprint=scope->>'fingerprint';
  IF NOT FOUND THEN RETURN; END IF;
  RETURN QUERY SELECT q.confirmed_intent_id FROM public.seats_lookup_publication_enqueue_receipt(
    p_source,p_original_attempt,original_holder) q;
END;
$custody$;
ALTER FUNCTION public.seats_read_reserved_enqueue_receipt(uuid,uuid) OWNER TO seats_publication_worker;
REVOKE ALL ON FUNCTION public.seats_read_reserved_enqueue_receipt(uuid,uuid) FROM PUBLIC,seats_app,seats_worker;
-- Only this two-argument read entry could receive a later, separately reviewed
-- EXECUTE for the seats_worker login. The inner lookup and finalizer stay private.

CREATE FUNCTION public.seats_finalize_publication_enqueue(
  p_tenant uuid,p_source uuid,p_lease uuid,p_token text,p_holder text,p_revision bigint,
  p_attempt uuid,p_origin text,p_recipient text,p_proof text,p_purpose text,p_safety text,
  p_expires text,p_prior text)
RETURNS TABLE(intent_id uuid,created boolean,intent_state text,outcome text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $body$
DECLARE
  first_micros numeric := extract(epoch FROM clock_timestamp())*1000000;
  sampled_micros numeric;
  lease public.messaging_worker_lease%ROWTYPE;
  frame jsonb; notice jsonb; business_class text; stored_id uuid; stored_state text;
  inserted boolean := false; deadline numeric;
BEGIN
  IF p_token IS NULL OR p_token !~ '^[0-9a-f]{64}$' OR p_revision IS NULL OR p_revision<1
     OR p_attempt IS NULL OR p_purpose IS NULL OR p_purpose NOT IN ('assignment','changed_assignment')
     OR p_expires IS NULL OR p_expires !~ '^[1-9][0-9]{0,24}$'
     OR p_prior IS NULL OR p_prior !~ '^[1-9][0-9]{0,20}$'
     OR EXISTS (SELECT FROM unnest(ARRAY[p_origin,p_recipient,p_proof,p_safety]) f(value)
                WHERE value IS NULL OR value !~ '^[0-9a-f]{64}$') THEN RETURN; END IF;
  IF first_micros<p_prior::numeric OR first_micros>=p_expires::numeric THEN RETURN; END IF;
  lease := public.seats_checked_publication_worker_lease(p_tenant,p_source,p_lease,p_holder,
    encode(public.digest(p_token,'sha256'),'hex'),p_revision);
  IF lease.lease_id IS NULL OR NOT public.seats_publication_revision_open(lease.tenant_id,lease.job_id)
     OR p_expires::numeric>extract(epoch FROM lease.lease_until)*1000000 THEN RETURN; END IF;
  PERFORM 1 FROM public.publication_enqueue_reservation r
    WHERE r.tenant_id=lease.tenant_id AND r.source_outbox_id=lease.job_id AND r.attempt_id=p_attempt
      AND r.holder_id=p_holder AND r.source_fingerprint=lease.source_fingerprint;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT f.origin INTO STRICT frame FROM public.seats_read_publication_origin(
    lease.tenant_id,lease.job_id,lease.lease_id,p_token,p_holder,p_revision) f;
  notice := frame->'notice';
  IF notice IS NULL OR notice IS DISTINCT FROM frame->'outboxNotice'
     OR notice->>'purpose' IS DISTINCT FROM p_purpose
     OR notice->>'occurrenceRevision' IS DISTINCT FROM frame->>'currentOccurrenceRevision'
     OR notice->>'planRevision' IS DISTINCT FROM frame->>'currentPlanRevision'
     OR (notice->>'recipientPersonId')::uuid IS DISTINCT FROM lease.recipient_person_id THEN RETURN; END IF;
  business_class := CASE WHEN p_purpose='assignment' THEN 'first_assignment' ELSE lease.change_class END;
  IF business_class IS NULL OR business_class NOT IN ('first_assignment','changed_pickup','other_plan_change') THEN RETURN; END IF;
  deadline := least(p_expires::numeric,extract(epoch FROM (notice->>'expiresAt')::timestamptz)*1000000);

  -- Missing reviewed native dependencies (not callable permission substitutes):
  -- seats_resolve_current_publication_locator(1), seats_read_publication_relationship_facts(6),
  -- seats_read_publication_current_safety(6), seats_publication_decision_context(7),
  -- current route/contact/SMS planner, journal gate and private target-bound MAC verifier.
  -- Use exact publication-worker-rpc.ts 7E58DD65E56E178D755A7B8BE02432C3B82ABF900F3314C7D3973C373248A948,
  -- publication-current-decision.ts 12ABDA4E6A081C35147AF6C1852E82850CB77A7BC64191044D6AB5FCD8567E41,
  -- publication-current-decision-v3.ts C25FA33C5C5B12B17B5DA9EC9CF1948E28F9967597348A619117B269D814260F.
  -- Same-Tx verifier must authenticate all 21 v3 fields, including target/backend/Tx,
  -- lease token binding, attempt, origin/recipient/safety fingerprints, purpose,
  -- expiry and the prior clock floor. Pin all about-person decisions and current
  -- consent, route, journal and suppression facts under the shared locks.
  -- There is no reviewed SQL key/verification interface in this edition.
  -- The stop stays for every database without the local/test admission marker.
  -- With the marker, p_origin/p_recipient/p_proof/p_safety are shape-checked only:
  -- nothing here authenticates them, which is why this path is mock delivery only.
  IF NOT public.seats_local_mock_delivery_admitted() THEN
  RAISE EXCEPTION 'Current v3 publication decision verifier unavailable' USING ERRCODE='55000';
  END IF;

  -- Positive continuation. Reachable only in an admitted local/test database, or after
  -- the hold is replaced by a reviewed native verification in this same transaction.
  SELECT i.intent_id,i.state INTO stored_id,stored_state FROM public.publication_enqueue_receipt r
    JOIN public.message_intent i ON i.tenant_id=r.tenant_id AND i.intent_id=r.intent_id
    WHERE r.tenant_id=lease.tenant_id AND r.attempt_id=p_attempt AND i.source_outbox_id=lease.job_id
      AND i.logical_key=notice->>'logicalKey';
  IF NOT FOUND THEN
    INSERT INTO public.message_intent AS i(tenant_id,intent_id,state,source_outbox_id,plan_id,occurrence_id,
      recipient_person_id,logical_key,purpose,delivery_class,template_id,template_version,params,revision_pins,
      pinned_locale,subject_revision)
    VALUES(lease.tenant_id,gen_random_uuid(),'pending',lease.job_id,(notice->>'planId')::uuid,lease.occurrence_id,
      lease.recipient_person_id,notice->>'logicalKey',p_purpose,business_class,notice->>'template',
      (notice->>'templateVersion')::integer,notice->'params',jsonb_build_object(
        'occurrence',(notice->>'occurrenceRevision')::bigint,'plan',(notice->>'planRevision')::bigint,
        'contact',(notice->>'contactRevision')::bigint,'consent',(notice->>'consentRevision')::bigint,
        'recipientAuthority',(notice->>'recipientAuthorityRevision')::bigint),
      notice->>'locale',(notice->>'planRevision')::integer)
    ON CONFLICT DO NOTHING RETURNING i.intent_id,i.state INTO stored_id,stored_state;
    IF NOT FOUND THEN RAISE EXCEPTION 'Publication identity requires reconciliation'; END IF;
    INSERT INTO public.publication_enqueue_receipt(tenant_id,attempt_id,intent_id)
      VALUES(lease.tenant_id,p_attempt,stored_id);
    inserted := true;
  END IF;
  PERFORM 1 FROM public.seats_require_publication_worker_lease(
    p_tenant,p_source,p_lease,p_token,p_holder,p_revision);
  IF NOT FOUND THEN RAISE EXCEPTION 'Publication lease no longer current'; END IF;
  sampled_micros := extract(epoch FROM clock_timestamp())*1000000;
  IF sampled_micros<first_micros OR sampled_micros>=deadline
     OR NOT public.seats_publication_revision_open(lease.tenant_id,lease.job_id) THEN
    RAISE EXCEPTION 'Publication decision no longer current';
  END IF;
  RETURN QUERY SELECT stored_id,inserted,stored_state,'enqueued'::text;
END;
$body$;
ALTER FUNCTION public.seats_finalize_publication_enqueue(uuid,uuid,uuid,text,text,bigint,uuid,text,text,text,text,text,text,text)
  OWNER TO seats_publication_worker;
REVOKE ALL ON FUNCTION public.seats_finalize_publication_enqueue(uuid,uuid,uuid,text,text,bigint,uuid,text,text,text,text,text,text,text)
  FROM PUBLIC,seats_app,seats_worker;
-- Guarded dispatch must independently acquire 0014 locks/lease and apply
-- revision_open and fresh recipient/suppression checks immediately before its
-- durable pre-provider claim. Lookup of an in-flight original attempt is separate.
