-- RD-2d (Pair 2). A join-code applicant got an opaque status token that the page keeps only in
-- memory (nothing private is written to browser storage), so closing or reloading the page before a
-- leader approved left them with no way back to their request: signing in again showed nothing.
--
-- This reader lets the applicant find their own open request again after proving the same phone
-- number. It answers only for the identity asked about, only when that identity's number is
-- verified and equals the number typed on the request, and only for a request still waiting or
-- approved. It returns at most one row: an approved request before a waiting one (so an approval in
-- one ward is never hidden by a newer request in another), then the newest. A declined or accepted request gives no row: an
-- accepted applicant is a member and signs in normally. The request's name, birth date and phone
-- never leave the function.

CREATE FUNCTION seats_people_own_join(p_auth_user uuid)
RETURNS TABLE (tenant_id uuid, request_id uuid, state text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $body$
  SELECT r.tenant_id, r.request_id, r.state
  FROM identity_user u
  JOIN join_request r ON r.phone = u.phone_number
  WHERE u.id = p_auth_user
    AND u.phone_number_verified
    AND u.phone_number IS NOT NULL
    AND r.state IN ('waiting', 'approved')
  ORDER BY (r.state = 'approved') DESC, r.created_at DESC, r.request_id DESC
  LIMIT 1
$body$;

REVOKE ALL ON FUNCTION seats_people_own_join(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION seats_people_own_join(uuid) TO seats_app;
