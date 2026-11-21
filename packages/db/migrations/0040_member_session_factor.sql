-- omni21 RD-2 (Pair 2). packages/domain/auth/src/member-session-factor.ts reads this function on
-- every authorizeCurrentPurpose call (calendar, join approval, traveler facts, offers, events), but
-- no migration ever defined it, so every purpose-guarded route failed on a real database.
--
-- This is the individual-account reader: one live session of one identity linked to one current
-- member of the named ward. Shared companionship accounts (WP-09) have no storage yet and get no
-- row here, which the caller treats as denied; they never fall back to an individual witness.
-- It answers only for the exact session/user/ward asked about, never a list.

GRANT SELECT ON identity_session TO seats_authorizer;
CREATE POLICY identity_session_authorizer_lookup ON identity_session
  FOR SELECT TO seats_authorizer
  USING (true);

CREATE FUNCTION public.seats_read_member_session_factor(p_session uuid, p_user uuid, p_tenant uuid)
RETURNS TABLE (
  session_id uuid,
  user_id uuid,
  tenant_id uuid,
  principal_id uuid,
  session_kind text,
  companionship_id uuid,
  factor_generation bigint,
  verification_id uuid,
  acting_occupant_id uuid,
  credential_version text,
  authority_revision text,
  observed_at timestamptz,
  valid_until timestamptz,
  source_ref text
)
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $body$
  SELECT s.id, s.user_id, m.tenant_id, l.person_id, 'individual'::text,
         NULL::uuid, NULL::bigint, NULL::uuid, NULL::uuid, NULL::text,
         encode(sha256(convert_to(concat_ws('|', 'member-session-individual-v1', s.id::text, s.user_id::text,
           m.tenant_id::text, l.person_id::text, m.revision::text, l.linked_at::text), 'UTF8')), 'hex'),
         clock_timestamp(), s.expires_at,
         'assisted24:member-session:individual:' || l.person_id::text
  FROM public.identity_session s
  JOIN public.person_auth_link l ON l.auth_user_id = s.user_id AND l.revoked_at IS NULL
  JOIN public.membership m ON m.person_id = l.person_id AND m.tenant_id = p_tenant
    AND 'member' = ANY (m.capabilities)
  WHERE s.id = p_session AND s.user_id = p_user AND s.expires_at > clock_timestamp()
$body$;

ALTER FUNCTION public.seats_read_member_session_factor(uuid, uuid, uuid) OWNER TO seats_authorizer;
REVOKE ALL ON FUNCTION public.seats_read_member_session_factor(uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.seats_read_member_session_factor(uuid, uuid, uuid) TO seats_app;
