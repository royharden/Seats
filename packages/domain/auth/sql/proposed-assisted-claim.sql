-- Apply in a single INT-owned migration transaction after all private owners
-- are qualified. A pre-existing role with this name requires separate audit.
CREATE ROLE seats_assisted_claim_owner NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION;
GRANT USAGE ON SCHEMA public TO seats_assisted_claim_owner;
GRANT SELECT (id,user_id,expires_at) ON public.identity_session TO seats_assisted_claim_owner;
CREATE POLICY assisted_claim_session_read ON public.identity_session FOR SELECT TO seats_assisted_claim_owner USING (true);
GRANT EXECUTE ON FUNCTION public.seats_lock_current_authority(uuid,uuid) TO seats_assisted_claim_owner;

-- This private operation holds both identity rows through the caller's COMMIT.
-- The lock role owns no tables. Its column-level UPDATE privilege satisfies
-- PostgreSQL row-lock permission checks. FORCE RLS rejects any updated tuple,
-- including under another permissive policy. No app/worker role membership.
CREATE ROLE seats_assisted_identity_locker NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION;
GRANT USAGE ON SCHEMA public TO seats_assisted_identity_locker;
GRANT SELECT (id,user_id,expires_at), UPDATE (id) ON public.identity_session TO seats_assisted_identity_locker;
GRANT SELECT (id,phone_number,phone_number_verified), UPDATE (id) ON public.identity_user TO seats_assisted_identity_locker;
CREATE POLICY assisted_locker_reads ON public.identity_session FOR SELECT TO seats_assisted_identity_locker USING (true);
CREATE POLICY assisted_locker_reads ON public.identity_user FOR SELECT TO seats_assisted_identity_locker USING (true);
CREATE POLICY assisted_locker_rowlocks ON public.identity_session FOR UPDATE TO seats_assisted_identity_locker USING (true) WITH CHECK (false);
CREATE POLICY assisted_locker_rowlocks ON public.identity_user FOR UPDATE TO seats_assisted_identity_locker USING (true) WITH CHECK (false);
CREATE POLICY assisted_locker_no_writes ON public.identity_session AS RESTRICTIVE FOR UPDATE TO seats_assisted_identity_locker USING (true) WITH CHECK (false);
CREATE POLICY assisted_locker_no_writes ON public.identity_user AS RESTRICTIVE FOR UPDATE TO seats_assisted_identity_locker USING (true) WITH CHECK (false);

CREATE FUNCTION public.seats_lock_assisted_claimant_phone(p_session uuid,p_user uuid)
RETURNS TABLE(phone text, valid_until timestamptz)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 SELECT u.phone_number,s.expires_at INTO phone,valid_until
 FROM public.identity_session s JOIN public.identity_user u ON u.id=s.user_id
 WHERE session_user='seats_app' AND current_setting('transaction_isolation')='read committed'
 AND s.id=p_session AND s.user_id=p_user AND s.expires_at>clock_timestamp()
 AND u.phone_number_verified IS TRUE AND u.phone_number IS NOT NULL
 FOR SHARE OF s,u;
 -- A wait for an unchanged identity tuple can outlive the session.
 IF FOUND AND clock_timestamp()<valid_until THEN RETURN NEXT; END IF;
END;
$$;
ALTER FUNCTION public.seats_lock_assisted_claimant_phone(uuid,uuid) OWNER TO seats_assisted_identity_locker;
REVOKE ALL ON FUNCTION public.seats_lock_assisted_claimant_phone(uuid,uuid) FROM PUBLIC,seats_app,seats_worker;
GRANT EXECUTE ON FUNCTION public.seats_lock_assisted_claimant_phone(uuid,uuid) TO seats_assisted_claim_owner;

-- Installation-time catalog guard. Live role and concurrency qualification
-- belongs to the restricted target. This proposal has never executed there.
DO $locked_acl$
DECLARE rel regclass;
BEGIN
 FOREACH rel IN ARRAY ARRAY['public.identity_session'::regclass,'public.identity_user'::regclass] LOOP
  IF NOT EXISTS(SELECT FROM pg_catalog.pg_class WHERE oid=rel AND relrowsecurity AND relforcerowsecurity
    AND relowner <> 'seats_assisted_identity_locker'::regrole)
    OR has_table_privilege('seats_assisted_identity_locker',rel,'UPDATE')
    OR has_table_privilege('seats_assisted_identity_locker',rel,'INSERT,DELETE,TRUNCATE')
    OR NOT has_column_privilege('seats_assisted_identity_locker',rel,'id','UPDATE')
    OR EXISTS(SELECT FROM pg_catalog.pg_attribute a WHERE a.attrelid=rel AND a.attnum>0 AND NOT a.attisdropped
      AND a.attname<>'id' AND has_column_privilege('seats_assisted_identity_locker',rel,a.attnum,'UPDATE'))
    THEN RAISE EXCEPTION 'assisted identity lock role is unqualified'; END IF;
 END LOOP;
 IF EXISTS(SELECT FROM pg_catalog.pg_auth_members WHERE roleid='seats_assisted_identity_locker'::regrole
    OR member='seats_assisted_identity_locker'::regrole)
    OR has_function_privilege('seats_app','public.seats_lock_assisted_claimant_phone(uuid,uuid)','EXECUTE')
    OR has_function_privilege('seats_worker','public.seats_lock_assisted_claimant_phone(uuid,uuid)','EXECUTE')
    THEN RAISE EXCEPTION 'assisted identity lock function ACL is unqualified'; END IF;
END
$locked_acl$;

-- Unnumbered intake boundary. Requires the assisted source owner's private,
-- lock-taking matcher for a current adult subject, verified phone, exact name
-- and address, and the subject's active link/version. It must yield exactly
-- one row or none. No household membership is required of the claimant.
-- Install transactionally only after binding the matcher and restricted owner.
CREATE TABLE public.assisted_claim_request (
  tenant_id uuid NOT NULL,
  subject_id uuid NOT NULL,
  link_id uuid NOT NULL,
  subject_revision integer NOT NULL CHECK (subject_revision > 0),
  claimant_user_id uuid NOT NULL REFERENCES public.identity_user(id),
  claimant_session_id uuid NOT NULL,
  submitted_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, subject_id, link_id, claimant_user_id),
  FOREIGN KEY (tenant_id,subject_id) REFERENCES public.people_profile(tenant_id,person_id)
);
ALTER TABLE public.assisted_claim_request ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.assisted_claim_request FORCE ROW LEVEL SECURITY;
CREATE POLICY claim_owner_only ON public.assisted_claim_request TO seats_assisted_claim_owner USING (true) WITH CHECK (true);
REVOKE ALL ON public.assisted_claim_request FROM PUBLIC, seats_app, seats_worker;

CREATE FUNCTION public.seats_request_assisted_claim(
  p_session uuid, p_user uuid, p_name text, p_address text
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  matched record;
BEGIN
  IF session_user <> 'seats_app' OR current_setting('transaction_isolation') <> 'read committed'
     OR p_name IS NULL OR length(btrim(p_name)) NOT BETWEEN 1 AND 200
     OR p_address IS NULL OR length(btrim(p_address)) NOT BETWEEN 1 AND 500
     OR NOT public.seats_lock_current_authority(p_session,p_user) THEN RETURN; END IF;
  BEGIN
    SELECT m.tenant_id,m.subject_id,m.link_id,m.subject_revision,locked.valid_until INTO STRICT matched
    FROM public.seats_lock_assisted_claimant_phone(p_session,p_user) locked
    CROSS JOIN LATERAL public.seats_match_private_assisted_adult(
      p_session,p_user,locked.phone,btrim(p_name),btrim(p_address)) m;
  EXCEPTION WHEN no_data_found OR too_many_rows THEN RETURN;
  END;
  IF clock_timestamp() >= matched.valid_until THEN RETURN; END IF;
  BEGIN
    INSERT INTO public.assisted_claim_request AS existing
    (tenant_id,subject_id,link_id,subject_revision,claimant_user_id,claimant_session_id,submitted_at)
    VALUES (matched.tenant_id,matched.subject_id,matched.link_id,matched.subject_revision,p_user,p_session,clock_timestamp())
    ON CONFLICT (tenant_id,subject_id,link_id,claimant_user_id) DO UPDATE
      SET claimant_session_id=EXCLUDED.claimant_session_id,subject_revision=EXCLUDED.subject_revision,
          submitted_at=EXCLUDED.submitted_at
      WHERE existing.claimant_session_id IS DISTINCT FROM EXCLUDED.claimant_session_id
         OR existing.subject_revision IS DISTINCT FROM EXCLUDED.subject_revision;
    -- A conflicting request may hold the unique key until after expiry.
    -- Undo this block's INSERT or UPDATE before returning the neutral response.
    IF clock_timestamp() >= matched.valid_until THEN
      RAISE EXCEPTION USING ERRCODE='P4C02', MESSAGE='claimant session expired';
    END IF;
  EXCEPTION WHEN SQLSTATE 'P4C02' THEN RETURN;
  END;
END;
$$;
REVOKE ALL ON FUNCTION public.seats_request_assisted_claim(uuid,uuid,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.seats_request_assisted_claim(uuid,uuid,text,text) TO seats_app;

-- The owner-only source24 resolver must issue human confirmation in THIS
-- transaction for this command, account, link and independently verified
-- claimant. It must recheck live claimant contact and current reviewer factor.
CREATE FUNCTION public.seats_resolve_confirmed_assisted_claim(
 p_session uuid,p_user uuid,p_tenant uuid,p_subject uuid,p_confirmation uuid,p_command uuid,p_revision integer
) RETURNS TABLE(account_id uuid,link_id uuid,claimant_user_id uuid,claimant_session_id uuid,confirmation_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF session_user <> 'seats_app' OR current_setting('transaction_isolation') <> 'read committed'
    OR NOT public.seats_lock_current_authority(p_session,p_user) THEN RETURN; END IF;
 RETURN QUERY
 SELECT a.account_id,r.link_id,r.claimant_user_id,r.claimant_session_id,p_confirmation
 FROM public.seats_issue_verified_assisted_claim24(p_session,p_user,p_tenant,p_subject,p_confirmation,p_command,p_revision) a
 JOIN public.assisted_claim_request r ON (r.tenant_id,r.subject_id,r.link_id,r.subject_revision,r.claimant_user_id,r.claimant_session_id)
   = (p_tenant,p_subject,a.link_id,p_revision,a.claimant_user_id,a.claimant_session_id)
 WHERE r.claimant_user_id<>p_user AND r.claimant_session_id<>p_session
 FOR UPDATE OF r;
END;
$$;

-- Each source owner derives its digest from a complete locked preloss snapshot,
-- including an empty set. Neither digest is authority to read protected rows.
CREATE FUNCTION public.seats_capture_assisted_claim_markers(p_session uuid,p_user uuid,p_selection jsonb)
RETURNS TABLE(kind text,source_digest text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF session_user <> 'seats_app' OR current_setting('transaction_isolation') <> 'read committed'
    OR NOT public.seats_lock_current_authority(p_session,p_user) THEN RETURN; END IF;
 RETURN QUERY SELECT 'assisted-block-control'::text,b.source_digest FROM public.seats_capture_assisted_block_control25(p_session,p_user,p_selection) b
 UNION ALL
 SELECT 'request-person-control'::text,r.source_digest FROM public.seats_capture_assisted_request_control35(p_session,p_user,p_selection) r;
END;
$$;

CREATE TABLE public.assisted_claim_history_attachment (
 tenant_id uuid NOT NULL,subject_id uuid NOT NULL,account_id uuid NOT NULL,confirmation_id uuid NOT NULL,
 PRIMARY KEY (tenant_id,subject_id), UNIQUE(tenant_id,confirmation_id),
 FOREIGN KEY (tenant_id,subject_id) REFERENCES public.people_profile(tenant_id,person_id),
 FOREIGN KEY (tenant_id,account_id) REFERENCES public.people_profile(tenant_id,person_id),
 CHECK(subject_id<>account_id)
);
ALTER TABLE public.assisted_claim_history_attachment ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.assisted_claim_history_attachment FORCE ROW LEVEL SECURITY;
CREATE POLICY claim_owner_only ON public.assisted_claim_history_attachment TO seats_assisted_claim_owner USING (true) WITH CHECK (true);
REVOKE ALL ON public.assisted_claim_history_attachment FROM PUBLIC,seats_app,seats_worker;

-- No direct history or mutation grants. This definer MUST have only the rights
-- for these two private tables and execution of the qualified owner functions.
CREATE FUNCTION public.seats_merge_confirmed_assisted_claim(p_proofs jsonb) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
 proof jsonb; selected jsonb; resolved record; took integer; consumed boolean;
BEGIN
 IF session_user <> 'seats_app' OR current_setting('transaction_isolation') <> 'read committed'
    OR jsonb_typeof(p_proofs) IS DISTINCT FROM 'array' THEN RETURN false; END IF;
 IF jsonb_array_length(p_proofs)<>2 THEN RETURN false; END IF;
 proof:=p_proofs->0; selected:=proof->'selection';
 IF (proof-'effect') IS DISTINCT FROM ((p_proofs->1)-'effect')
    OR (proof->>'originalTransactionId')::xid8 IS DISTINCT FROM pg_current_xact_id_if_assigned()
    OR NOT public.seats_lock_current_authority((proof->>'sessionId')::uuid,(proof->>'userId')::uuid)
    THEN RETURN false; END IF;
 -- Fixed source24 must verify the original issued metadata, command/version,
 -- independent claimant and confirmation, plus BOTH source25/35 private
 -- markers. It locks and consumes once, revokes stewardship, moves blocks,
 -- and resets future rides pending fresh subject confirmation and consent.
 -- A JSON digest from the caller never satisfies either private owner.
 BEGIN
  SELECT * INTO STRICT resolved FROM public.seats_apply_locked_assisted_claim24(p_proofs);
 EXCEPTION WHEN no_data_found OR too_many_rows THEN RAISE EXCEPTION USING ERRCODE='P4C01', MESSAGE='assisted claim unavailable'; END;
 IF (resolved.tenant_id,resolved.subject_id,resolved.account_id,resolved.link_id,resolved.confirmation_id,resolved.command_id)
    IS DISTINCT FROM ((selected->>'tenantId')::uuid,(selected->>'subjectId')::uuid,(selected->>'accountId')::uuid,
      (selected->>'linkId')::uuid,(selected->>'confirmationId')::uuid,(selected->>'commandId')::uuid)
    OR resolved.claimant_user_id IS NULL OR resolved.claimant_user_id=(proof->>'userId')::uuid THEN
   RAISE EXCEPTION USING ERRCODE='P4C01', MESSAGE='assisted claim unavailable';
 END IF;
 SELECT public.seats_recheck_assisted_claim_consumed24((proof->>'sessionId')::uuid,(proof->>'userId')::uuid,
   resolved.tenant_id,(proof->>'principalId')::uuid,resolved.subject_id,resolved.account_id,resolved.link_id,
   resolved.confirmation_id,(proof->>'originalTransactionId')::xid8) INTO consumed;
 IF consumed IS DISTINCT FROM true THEN RAISE EXCEPTION USING ERRCODE='P4C01', MESSAGE='assisted claim unavailable'; END IF;
 DELETE FROM public.assisted_claim_request WHERE tenant_id=resolved.tenant_id AND subject_id=resolved.subject_id
   AND link_id=resolved.link_id AND claimant_user_id=resolved.claimant_user_id
   AND claimant_session_id=resolved.claimant_session_id AND subject_revision=resolved.subject_revision;
 GET DIAGNOSTICS took=ROW_COUNT;
 IF took<>1 THEN RAISE EXCEPTION USING ERRCODE='P4C01', MESSAGE='assisted claim unavailable'; END IF;
 INSERT INTO public.assisted_claim_history_attachment VALUES
   (resolved.tenant_id,resolved.subject_id,resolved.account_id,resolved.confirmation_id);
 RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.seats_resolve_confirmed_assisted_claim(uuid,uuid,uuid,uuid,uuid,uuid,integer),
 public.seats_capture_assisted_claim_markers(uuid,uuid,jsonb), public.seats_merge_confirmed_assisted_claim(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.seats_resolve_confirmed_assisted_claim(uuid,uuid,uuid,uuid,uuid,uuid,integer),
 public.seats_capture_assisted_claim_markers(uuid,uuid,jsonb), public.seats_merge_confirmed_assisted_claim(jsonb) TO seats_app;

-- The history source adapter invokes this only on a fresh original request.
-- A past steward cannot claim the subject's own-history read scope.
CREATE FUNCTION public.seats_read_own_assisted_history_attachment(
 p_session uuid,p_user uuid,p_tenant uuid,p_subject uuid
) RETURNS TABLE(subject_id uuid,account_id uuid)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT h.subject_id,h.account_id FROM public.assisted_claim_history_attachment h
 JOIN public.person_auth_link l ON l.person_id=h.account_id AND l.auth_user_id=p_user AND l.revoked_at IS NULL
 WHERE h.tenant_id=p_tenant AND h.subject_id=p_subject AND session_user='seats_app'
 AND current_setting('transaction_isolation')='read committed'
 AND public.seats_lock_current_authority(p_session,p_user)
$$;
REVOKE ALL ON FUNCTION public.seats_read_own_assisted_history_attachment(uuid,uuid,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.seats_read_own_assisted_history_attachment(uuid,uuid,uuid,uuid) TO seats_app;
GRANT SELECT (person_id,auth_user_id,revoked_at) ON public.person_auth_link TO seats_assisted_claim_owner;
GRANT SELECT,INSERT,UPDATE,DELETE ON public.assisted_claim_request TO seats_assisted_claim_owner;
GRANT SELECT,INSERT ON public.assisted_claim_history_attachment TO seats_assisted_claim_owner;

-- Refuse installation if private operations are directly app- or worker-callable.
-- Each qualified owner validates its original session, live source and private
-- markers inside its fixed function. The wrapper role has no private-table grant.
DO $acl$
DECLARE f regprocedure;
BEGIN
 FOREACH f IN ARRAY ARRAY[
  'public.seats_match_private_assisted_adult(uuid,uuid,text,text,text)'::regprocedure,
  'public.seats_issue_verified_assisted_claim24(uuid,uuid,uuid,uuid,uuid,uuid,integer)'::regprocedure,
  'public.seats_capture_assisted_block_control25(uuid,uuid,jsonb)'::regprocedure,
  'public.seats_capture_assisted_request_control35(uuid,uuid,jsonb)'::regprocedure,
  'public.seats_apply_locked_assisted_claim24(jsonb)'::regprocedure
 ] LOOP
  IF has_function_privilege('seats_app',f,'EXECUTE') OR has_function_privilege('seats_worker',f,'EXECUTE')
    THEN RAISE EXCEPTION 'private source function ACL is unqualified: %',f; END IF;
  EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO seats_assisted_claim_owner',f);
 END LOOP;
END
$acl$;
GRANT EXECUTE ON FUNCTION public.seats_recheck_assisted_claim_consumed24(uuid,uuid,uuid,uuid,uuid,uuid,uuid,uuid,xid8)
 TO seats_assisted_claim_owner;
ALTER FUNCTION public.seats_request_assisted_claim(uuid,uuid,text,text) OWNER TO seats_assisted_claim_owner;
ALTER FUNCTION public.seats_resolve_confirmed_assisted_claim(uuid,uuid,uuid,uuid,uuid,uuid,integer) OWNER TO seats_assisted_claim_owner;
ALTER FUNCTION public.seats_capture_assisted_claim_markers(uuid,uuid,jsonb) OWNER TO seats_assisted_claim_owner;
ALTER FUNCTION public.seats_merge_confirmed_assisted_claim(jsonb) OWNER TO seats_assisted_claim_owner;
ALTER FUNCTION public.seats_read_own_assisted_history_attachment(uuid,uuid,uuid,uuid) OWNER TO seats_assisted_claim_owner;
