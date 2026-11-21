-- RD-4 (Pair 4 range 0060-0069). Promoted from
-- packages/domain/messaging/sql/proposed-publication-enqueue-prepare.sql; body unchanged.
-- Requires 0014 (source/lease). First transaction of the source-scoped worker protocol.
-- The caller may proceed from "prepared" only after it observes COMMIT. This never creates
-- an intent, a delivery attempt, a lease, a permission to submit, or an external effect.
-- Match String.trim() and the worker's 200 UTF-16-code-unit limit.
CREATE FUNCTION public.seats_publication_enqueue_holder_valid(p_holder text)
RETURNS boolean LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp AS $valid$
  SELECT length(p_holder) BETWEEN 1 AND 200
    AND p_holder COLLATE "C" = btrim(p_holder,
      U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF')
    AND length(p_holder) + length(regexp_replace(p_holder COLLATE "C", U&'[^\+010000-\+10FFFF]', '', 'g')) <= 200;
$valid$;
ALTER FUNCTION public.seats_publication_enqueue_holder_valid(text) OWNER TO seats_publication_worker;
REVOKE ALL ON FUNCTION public.seats_publication_enqueue_holder_valid(text) FROM PUBLIC, seats_app, seats_worker;

CREATE TABLE public.publication_enqueue_reservation (
  tenant_id uuid NOT NULL,
  source_outbox_id uuid NOT NULL,
  attempt_id uuid NOT NULL,
  holder_id text NOT NULL CHECK (public.seats_publication_enqueue_holder_valid(holder_id)),
  source_fingerprint text NOT NULL CHECK (length(source_fingerprint) = 64),
  PRIMARY KEY (tenant_id, source_outbox_id),
  UNIQUE (tenant_id, attempt_id),
  FOREIGN KEY (tenant_id, source_outbox_id) REFERENCES public.domain_outbox(tenant_id, outbox_id)
);

ALTER TABLE public.publication_enqueue_reservation ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.publication_enqueue_reservation FORCE ROW LEVEL SECURITY;
CREATE POLICY enqueue_reservation_scope ON public.publication_enqueue_reservation
  TO seats_publication_worker
  USING (tenant_id = nullif(current_setting('seats.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('seats.tenant_id', true), '')::uuid);
REVOKE ALL ON public.publication_enqueue_reservation FROM PUBLIC, seats_app, seats_worker;
GRANT SELECT, INSERT ON public.publication_enqueue_reservation TO seats_publication_worker;

CREATE FUNCTION public.seats_prepare_publication_enqueue(p_source uuid, p_attempt uuid, p_holder text)
RETURNS TABLE(tenant_id uuid, attempt_id uuid, outcome text, intent_id uuid, intent_state text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $body$
DECLARE
  source_scope jsonb;
  source_tenant uuid;
  source_digest text;
  reserved_attempt uuid;
BEGIN
  -- 0014 checks the actual login, definer role, isolation level and memberships,
  -- fixes the tenant context, locks authority and reconstructs the stored source.
  source_scope := public.seats_publication_worker_source(NULL, p_source);
  IF source_scope IS NULL OR (source_scope->>'source')::uuid IS DISTINCT FROM p_source
     OR p_attempt IS NULL OR public.seats_publication_enqueue_holder_valid(p_holder) IS NOT TRUE THEN RETURN; END IF;
  source_tenant := (source_scope->>'tenant')::uuid;
  source_digest := source_scope->>'fingerprint';
  IF source_tenant IS NULL OR source_digest IS NULL OR source_digest !~ '^[0-9a-f]{64}$' THEN RETURN; END IF;

  INSERT INTO public.publication_enqueue_reservation AS r
    (tenant_id, source_outbox_id, attempt_id, holder_id, source_fingerprint)
    VALUES (source_tenant, p_source, p_attempt, p_holder, source_digest)
    ON CONFLICT DO NOTHING
    RETURNING r.attempt_id INTO reserved_attempt;
  IF FOUND THEN
    RETURN QUERY SELECT source_tenant, reserved_attempt, 'prepared'::text, NULL::uuid, NULL::text;
    RETURN;
  END IF;

  -- A different source using this attempt gets no row. A repeated source never
  -- acquires a second attempt, even if the original holder lost its COMMIT reply.
  SELECT r.attempt_id INTO reserved_attempt FROM public.publication_enqueue_reservation r
    WHERE r.tenant_id = source_tenant AND r.source_outbox_id = p_source
      AND NOT EXISTS (
        SELECT 1 FROM public.publication_enqueue_reservation occupied
        WHERE occupied.tenant_id = source_tenant AND occupied.attempt_id = p_attempt
          AND occupied.source_outbox_id <> p_source
      );
  IF FOUND THEN
    RETURN QUERY SELECT source_tenant, reserved_attempt, 'reconcile_required'::text, NULL::uuid, NULL::text;
  END IF;
END;
$body$;
ALTER FUNCTION public.seats_prepare_publication_enqueue(uuid,uuid,text) OWNER TO seats_publication_worker;
REVOKE ALL ON FUNCTION public.seats_prepare_publication_enqueue(uuid,uuid,text) FROM PUBLIC, seats_app;
GRANT EXECUTE ON FUNCTION public.seats_prepare_publication_enqueue(uuid,uuid,text) TO seats_worker;

-- Later, separately reviewed transactions must bind this exact reservation to
-- its 0014 lease and a fresh same-transaction source/recipient/consent decision.
-- A finalizer must atomically link the reservation to one immutable intent or
-- persist a withheld decision. Only that durable result can establish a known replay.
-- Dispatch must recheck current authorization, suppression and due time under
-- the writer locks, then commit a single attempt, client reference and witness
-- before the bounded local provider call. An ambiguous commit or submission
-- goes to lookup-only reconciliation. Never create a new attempt to resolve it.
