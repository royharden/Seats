-- PLACEHOLDER seats-d02-schema
-- Proposed WP-02 tables (people, contacts, consent, households, guardians, entry).
-- Owner: D14 (SEATS-R01.T2.D14) under standing-orders addition 006 item 3.
-- Applied only to the seats_d02 database, after packages/db/migrations.
-- D13 lands the reviewed version as a numbered migration in packages/db/migrations;
-- this file is then deleted. It is not a migration and carries no number.
--
-- Every tenant-owned table has tenant_id, composite keys and FORCE ROW LEVEL SECURITY
-- on the foundation's seats.tenant_id setting. The only cross-tenant reads are the
-- two SECURITY DEFINER sign-in functions at the end, which return a person id and nothing else.

-- People facts inside one community. person (foundation) stays the global identity.
CREATE TABLE people_profile (
  tenant_id uuid NOT NULL REFERENCES tenant (tenant_id),
  person_id uuid NOT NULL REFERENCES person (person_id),
  given_name text NOT NULL CHECK (given_name <> ''),
  -- NULL birth date means the fact is missing; it is never inferred.
  birth_date date,
  sex text NOT NULL CHECK (sex IN ('female', 'male', 'unspecified')),
  car_seat_need text NOT NULL CHECK (car_seat_need IN ('none', 'needed', 'unknown')),
  -- 'merged': a record joined to the person's own account (identity_link); kept for history and undo.
  account_state text NOT NULL CHECK (account_state IN ('record', 'claimed', 'merged')),
  -- NULL message language means texts stay off until one of the three is chosen.
  message_language text CHECK (message_language IN ('en', 'es', 'pt-BR')),
  household_notices boolean NOT NULL DEFAULT true,
  created_by uuid NOT NULL REFERENCES person (person_id),
  created_at timestamptz NOT NULL,
  revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
  PRIMARY KEY (tenant_id, person_id)
);

CREATE TABLE spoken_language (
  tenant_id uuid NOT NULL,
  person_id uuid NOT NULL,
  language text NOT NULL CHECK (language <> ''),
  level text NOT NULL CHECK (level IN ('fluent', 'conversational', 'little')),
  PRIMARY KEY (tenant_id, person_id, language),
  FOREIGN KEY (tenant_id, person_id) REFERENCES people_profile (tenant_id, person_id)
);

-- A phone or email is a way in, separate from the person.
-- Uniqueness applies only to verified sign-in values, across all tenants.
CREATE TABLE contact_point (
  tenant_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  person_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('phone', 'email')),
  value text NOT NULL CHECK (value <> ''),
  state text NOT NULL CHECK (state IN ('unverified', 'pending', 'verified', 'retired', 'abandoned')),
  sign_in boolean NOT NULL,
  added_by uuid NOT NULL REFERENCES person (person_id),
  created_at timestamptz NOT NULL,
  verified_at timestamptz,
  retired_at timestamptz,
  PRIMARY KEY (tenant_id, contact_id),
  FOREIGN KEY (tenant_id, person_id) REFERENCES people_profile (tenant_id, person_id),
  CONSTRAINT contact_point_retired_time CHECK ((state = 'retired') = (retired_at IS NOT NULL))
);
CREATE UNIQUE INDEX contact_point_one_verified_sign_in
  ON contact_point (kind, value) WHERE state = 'verified' AND sign_in;
CREATE UNIQUE INDEX contact_point_one_live_per_person_kind
  ON contact_point (tenant_id, person_id, kind) WHERE state IN ('unverified', 'verified') AND sign_in;

-- Notices shown in the app (other sessions, household gaps).
CREATE TABLE account_notice (
  tenant_id uuid NOT NULL,
  notice_id uuid NOT NULL,
  person_id uuid NOT NULL,
  kind text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, notice_id),
  FOREIGN KEY (tenant_id, person_id) REFERENCES people_profile (tenant_id, person_id)
);

-- Text consent is per person and per number. The current row is the fact; consent_event is the log.
CREATE TABLE text_consent (
  tenant_id uuid NOT NULL,
  person_id uuid NOT NULL,
  phone text NOT NULL,
  state text NOT NULL CHECK (state IN ('given', 'stopped', 'disputed')),
  route text NOT NULL CHECK (route IN ('web', 'reply-yes', 'verbal', 'stop', 'dispute')),
  recorded_by uuid NOT NULL REFERENCES person (person_id),
  recorded_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, person_id, phone),
  FOREIGN KEY (tenant_id, person_id) REFERENCES people_profile (tenant_id, person_id)
);

CREATE TABLE consent_event (
  tenant_id uuid NOT NULL,
  event_id uuid NOT NULL,
  person_id uuid NOT NULL,
  phone text,
  kind text NOT NULL CHECK (kind IN (
    'consent-web', 'consent-reply-yes', 'consent-verbal', 'stop', 'dispute',
    'number-changed', 'household-notices-off', 'household-notices-on',
    'guardian-notices-off', 'guardian-notices-on', 'misdelivery-logged'
  )),
  recorded_by uuid NOT NULL REFERENCES person (person_id),
  recorded_at timestamptz NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (tenant_id, event_id),
  FOREIGN KEY (tenant_id, person_id) REFERENCES people_profile (tenant_id, person_id)
);

-- Households. A household relation never implies guardianship.
CREATE TABLE household (
  tenant_id uuid NOT NULL REFERENCES tenant (tenant_id),
  household_id uuid NOT NULL,
  started_on date NOT NULL,
  created_by uuid NOT NULL REFERENCES person (person_id),
  created_at timestamptz NOT NULL,
  revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
  PRIMARY KEY (tenant_id, household_id)
);

CREATE TABLE household_member (
  tenant_id uuid NOT NULL,
  household_id uuid NOT NULL,
  person_id uuid NOT NULL,
  -- 'record-holder' is the adult who added a record; nothing else follows from it.
  joined_on date NOT NULL,
  left_on date,
  added_by uuid NOT NULL REFERENCES person (person_id),
  PRIMARY KEY (tenant_id, household_id, person_id),
  FOREIGN KEY (tenant_id, household_id) REFERENCES household (tenant_id, household_id),
  FOREIGN KEY (tenant_id, person_id) REFERENCES people_profile (tenant_id, person_id)
);
CREATE UNIQUE INDEX household_member_one_current
  ON household_member (tenant_id, person_id) WHERE left_on IS NULL;

-- One-time household link offered by one adult to another adult's account.
CREATE TABLE household_link_offer (
  tenant_id uuid NOT NULL,
  offer_id uuid NOT NULL,
  from_person_id uuid NOT NULL,
  -- Bound when the other adult verifies and accepts; the link names nobody before that.
  to_person_id uuid,
  token_hash text NOT NULL UNIQUE,
  starts_on date NOT NULL,
  state text NOT NULL CHECK (state IN ('open', 'accepted', 'revoked', 'expired')),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  decided_at timestamptz,
  PRIMARY KEY (tenant_id, offer_id),
  FOREIGN KEY (tenant_id, from_person_id) REFERENCES people_profile (tenant_id, person_id),
  FOREIGN KEY (tenant_id, to_person_id) REFERENCES people_profile (tenant_id, person_id),
  CONSTRAINT household_link_offer_two_people CHECK (to_person_id IS NULL OR from_person_id <> to_person_id)
);

-- Parent-or-guardian record per adult and minor. Ends at 18 by birth date, judged on the date asked.
CREATE TABLE guardian_link (
  tenant_id uuid NOT NULL,
  link_id uuid NOT NULL,
  adult_id uuid NOT NULL,
  minor_id uuid NOT NULL,
  basis text NOT NULL CHECK (basis IN ('attested', 'holder-added')),
  state text NOT NULL CHECK (state IN ('proposed', 'accepted', 'declined', 'removed', 'disputed')),
  proposed_by uuid NOT NULL REFERENCES person (person_id),
  created_at timestamptz NOT NULL,
  accepted_at timestamptz,
  ended_at timestamptz,
  ended_by uuid REFERENCES person (person_id),
  notices_on boolean NOT NULL DEFAULT true,
  PRIMARY KEY (tenant_id, link_id),
  FOREIGN KEY (tenant_id, adult_id) REFERENCES people_profile (tenant_id, person_id),
  FOREIGN KEY (tenant_id, minor_id) REFERENCES people_profile (tenant_id, person_id),
  CONSTRAINT guardian_link_two_people CHECK (adult_id <> minor_id),
  CONSTRAINT guardian_link_accepted_time CHECK ((state = 'accepted') <= (accepted_at IS NOT NULL))
);
CREATE UNIQUE INDEX guardian_link_one_live
  ON guardian_link (tenant_id, adult_id, minor_id) WHERE state IN ('proposed', 'accepted', 'disputed');

-- Duplicate detection and merge: proposal, subject acceptance, confirmation, undo.
CREATE TABLE identity_link (
  tenant_id uuid NOT NULL,
  link_id uuid NOT NULL,
  record_person_id uuid NOT NULL,
  account_person_id uuid NOT NULL,
  state text NOT NULL CHECK (state IN ('proposed', 'subject-accepted', 'merged', 'declined', 'undone')),
  proposed_at timestamptz NOT NULL,
  subject_accepted_at timestamptz,
  confirmed_by uuid REFERENCES person (person_id),
  merged_at timestamptz,
  undone_by uuid REFERENCES person (person_id),
  undone_at timestamptz,
  -- What the merge moved (household rows, parent records), so an undo restores exactly that.
  moved jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (tenant_id, link_id),
  FOREIGN KEY (tenant_id, record_person_id) REFERENCES people_profile (tenant_id, person_id),
  FOREIGN KEY (tenant_id, account_person_id) REFERENCES people_profile (tenant_id, person_id),
  CONSTRAINT identity_link_two_people CHECK (record_person_id <> account_person_id)
);

-- Invitations, join-code requests and prepared entries. Membership itself stays in the foundation table.
CREATE TABLE invitation (
  tenant_id uuid NOT NULL REFERENCES tenant (tenant_id),
  invitation_id uuid NOT NULL,
  token_hash text NOT NULL UNIQUE,
  inviter_id uuid NOT NULL REFERENCES person (person_id),
  subject_person_id uuid,
  purpose text NOT NULL CHECK (purpose IN ('membership', 'teen-activation', 'prepared-entry')),
  state text NOT NULL CHECK (state IN ('open', 'revoked', 'consumed')),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  decided_at timestamptz,
  PRIMARY KEY (tenant_id, invitation_id),
  FOREIGN KEY (tenant_id, subject_person_id) REFERENCES people_profile (tenant_id, person_id)
);

-- The ward's join code. Requests wait for a person's approval; there is no auto-approve setting.
CREATE TABLE join_code (
  tenant_id uuid NOT NULL REFERENCES tenant (tenant_id),
  code_hash text NOT NULL UNIQUE,
  active boolean NOT NULL,
  created_by uuid NOT NULL REFERENCES person (person_id),
  created_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, code_hash)
);

-- A join-code request holds only what the applicant typed. No person, membership or text exists
-- until a super-leader approves and the applicant accepts with a verified number.
CREATE TABLE join_request (
  tenant_id uuid NOT NULL REFERENCES tenant (tenant_id),
  request_id uuid NOT NULL,
  given_name text NOT NULL CHECK (given_name <> ''),
  birth_date date,
  phone text NOT NULL,
  status_token_hash text NOT NULL UNIQUE,
  person_id uuid,
  state text NOT NULL CHECK (state IN ('waiting', 'approved', 'declined', 'accepted')),
  created_at timestamptz NOT NULL,
  decided_by uuid REFERENCES person (person_id),
  decided_at timestamptz,
  PRIMARY KEY (tenant_id, request_id),
  FOREIGN KEY (tenant_id, person_id) REFERENCES people_profile (tenant_id, person_id),
  -- The person is bound when an approved applicant starts confirming their number.
  CONSTRAINT join_request_person_when_accepted CHECK (state <> 'accepted' OR person_id IS NOT NULL),
  CONSTRAINT join_request_person_after_approval CHECK (person_id IS NULL OR state IN ('approved', 'accepted'))
);
CREATE INDEX join_request_recent ON join_request (tenant_id, created_at);

CREATE TABLE enrollment_entry (
  tenant_id uuid NOT NULL,
  entry_id uuid NOT NULL,
  subject_person_id uuid NOT NULL,
  preparer_id uuid NOT NULL REFERENCES person (person_id),
  kind text NOT NULL CHECK (kind IN ('with-phone', 'no-phone')),
  state text NOT NULL CHECK (state IN ('pending', 'accepted', 'set-aside', 'needs-coordinator', 'recorded')),
  -- A suspected duplicate is flagged without showing the preparer whom it resembles (BL-007 A4).
  possible_duplicate boolean NOT NULL DEFAULT false,
  invitation_id uuid,
  created_at timestamptz NOT NULL,
  decided_at timestamptz,
  PRIMARY KEY (tenant_id, entry_id),
  FOREIGN KEY (tenant_id, subject_person_id) REFERENCES people_profile (tenant_id, person_id),
  FOREIGN KEY (tenant_id, invitation_id) REFERENCES invitation (tenant_id, invitation_id)
);

CREATE TABLE role_choice (
  tenant_id uuid NOT NULL,
  person_id uuid NOT NULL,
  rider boolean NOT NULL,
  driver boolean NOT NULL,
  chosen_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, person_id),
  FOREIGN KEY (tenant_id, person_id) REFERENCES people_profile (tenant_id, person_id),
  CONSTRAINT role_choice_some CHECK (rider OR driver)
);

-- A person without a phone: the arrangement is attributed to the coordinator who recorded it.
CREATE TABLE no_phone_arrangement (
  tenant_id uuid NOT NULL,
  arrangement_id uuid NOT NULL,
  person_id uuid NOT NULL,
  recorded_by uuid NOT NULL REFERENCES person (person_id),
  legs text NOT NULL CHECK (legs IN ('both', 'outbound', 'return')),
  named_contact text NOT NULL CHECK (named_contact <> ''),
  contact_method text NOT NULL CHECK (contact_method <> ''),
  agreement text NOT NULL CHECK (agreement = 'spoken-recorded'),
  starts_on date NOT NULL,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, arrangement_id),
  FOREIGN KEY (tenant_id, person_id) REFERENCES people_profile (tenant_id, person_id)
);

-- Items that ask leaders to act. PLACEHOLDER seats-d02-leader-items: WP-07 owns the leader board.
CREATE TABLE people_leader_item (
  tenant_id uuid NOT NULL REFERENCES tenant (tenant_id),
  item_id uuid NOT NULL,
  kind text NOT NULL,
  subject_person_id uuid,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL,
  resolved_at timestamptz,
  PRIMARY KEY (tenant_id, item_id),
  FOREIGN KEY (tenant_id, subject_person_id) REFERENCES people_profile (tenant_id, person_id)
);

DO $body$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'people_profile', 'spoken_language', 'contact_point', 'account_notice',
    'text_consent', 'consent_event', 'household', 'household_member', 'household_link_offer',
    'guardian_link', 'identity_link', 'invitation', 'join_code', 'join_request', 'enrollment_entry',
    'role_choice', 'no_phone_arrangement', 'people_leader_item'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY %I ON %I USING (tenant_id = NULLIF(current_setting(''seats.tenant_id'', true), '''')::uuid) '
      'WITH CHECK (tenant_id = NULLIF(current_setting(''seats.tenant_id'', true), '''')::uuid)',
      t || '_isolation', t
    );
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO seats_app', t);
  END LOOP;
END
$body$;
GRANT DELETE ON spoken_language TO seats_app;

-- The foundation tables person, membership and auth_session have no RLS, so seats_app gets no write
-- grant on them (review F2). WP-02 writes them only through the SECURITY DEFINER functions below,
-- each of which checks its own narrow precondition and never upgrades capabilities.

-- A new global person with a server-generated id, only inside a tenant context.
CREATE FUNCTION seats_people_new_person(p_display_name text, p_created_at timestamptz)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $body$
DECLARE
  v_id uuid := gen_random_uuid();
BEGIN
  IF NULLIF(current_setting('seats.tenant_id', true), '') IS NULL THEN
    RAISE EXCEPTION 'a person is created only inside a tenant context';
  END IF;
  INSERT INTO person (person_id, display_name, created_at) VALUES (v_id, p_display_name, p_created_at);
  RETURN v_id;
END;
$body$;

-- A plain 'member' membership in the current tenant, granted only on a recorded basis that this
-- function verifies itself; it never changes an existing membership. Sign-in by code is never a
-- basis (INT2 ruling decisions.T2-005). 'invitation': an invitation in this tenant, consumed, whose
-- subject is this person or whose accepted entry names this person.
CREATE FUNCTION seats_people_grant_membership(p_person uuid, p_basis text, p_ref uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $body$
DECLARE
  v_tenant uuid := NULLIF(current_setting('seats.tenant_id', true), '')::uuid;
  v_ok boolean := false;
BEGIN
  IF v_tenant IS NULL THEN
    RETURN false;
  END IF;
  IF p_basis = 'invitation' THEN
    SELECT EXISTS (
      SELECT 1 FROM invitation i
      WHERE i.tenant_id = v_tenant AND i.invitation_id = p_ref AND i.state = 'consumed'
        AND (i.subject_person_id = p_person
             OR EXISTS (SELECT 1 FROM enrollment_entry e WHERE e.tenant_id = v_tenant AND e.invitation_id = p_ref
                          AND e.subject_person_id = p_person AND e.state = 'accepted'))
    ) INTO v_ok;
  ELSIF p_basis = 'join-request' THEN
    -- A super-leader of this ward approved it and the applicant accepted it as this person (BL-006 A3;
    -- review F18: the decider's seat is checked here, not only in application code).
    SELECT EXISTS (
      SELECT 1 FROM join_request r
      JOIN membership d ON d.tenant_id = r.tenant_id AND d.person_id = r.decided_by
      WHERE r.tenant_id = v_tenant AND r.request_id = p_ref AND r.state = 'accepted' AND r.person_id = p_person
        AND 'super-leader' = ANY (d.capabilities)
    ) INTO v_ok;
  ELSIF p_basis = 'no-phone' THEN
    -- BL-009 A2 (review F17): the seated enrollment coordinator recorded the arrangement of a person who
    -- asked for entry without a phone (their no-phone entry is now 'recorded'), who has no live phone
    -- (a person with a phone accepts for herself, BL-007 default), and who is not known to be under 18
    -- (minors go through BL-003).
    SELECT EXISTS (
      SELECT 1 FROM no_phone_arrangement a
      JOIN membership m ON m.tenant_id = a.tenant_id AND m.person_id = a.recorded_by
      JOIN people_profile p ON p.tenant_id = a.tenant_id AND p.person_id = a.person_id
      WHERE a.tenant_id = v_tenant AND a.arrangement_id = p_ref AND a.person_id = p_person
        AND 'enrollment-coordinator' = ANY (m.capabilities)
        AND p.account_state = 'record'
        AND (p.birth_date IS NULL OR p.birth_date <= (current_date - interval '18 years')::date)
        AND EXISTS (SELECT 1 FROM enrollment_entry e WHERE e.tenant_id = a.tenant_id AND e.subject_person_id = a.person_id
                      AND e.kind = 'no-phone' AND e.state = 'recorded')
        AND NOT EXISTS (SELECT 1 FROM contact_point c WHERE c.tenant_id = a.tenant_id AND c.person_id = a.person_id
                          AND c.kind = 'phone' AND c.state IN ('unverified', 'pending', 'verified'))
    ) INTO v_ok;
  END IF;
  IF NOT v_ok THEN
    RETURN false;
  END IF;
  INSERT INTO membership (tenant_id, person_id, capabilities) VALUES (v_tenant, p_person, ARRAY['member']::text[])
  ON CONFLICT (tenant_id, person_id) DO NOTHING;
  RETURN true;
END;
$body$;

REVOKE ALL ON FUNCTION seats_people_new_person(text, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION seats_people_grant_membership(uuid, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION seats_people_new_person(text, timestamptz) TO seats_app;
GRANT EXECUTE ON FUNCTION seats_people_grant_membership(uuid, text, uuid) TO seats_app;

-- One-time code challenges, outside any tenant. seats_app has no grant on this table and
-- RLS has no policy for it: it is reached only through the SECURITY DEFINER functions below,
-- which never tell the caller whether a value belongs to an account.
-- PLACEHOLDER seats-d02-verify-adapter: stands in for the Better Auth / Twilio Verify adapter.
-- Note for D13: these functions rely on an owner that bypasses RLS (superuser locally).
CREATE TABLE sign_in_challenge (
  challenge_id uuid PRIMARY KEY,
  purpose text NOT NULL CHECK (purpose IN ('sign-in', 'sign-up', 'number-change')),
  kind text NOT NULL CHECK (kind IN ('phone', 'email')),
  value text NOT NULL,
  tenant_id uuid,
  person_id uuid,
  contact_id uuid,
  code_hash text NOT NULL,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0)
);
CREATE INDEX sign_in_challenge_by_value ON sign_in_challenge (kind, value, created_at);
ALTER TABLE sign_in_challenge ENABLE ROW LEVEL SECURITY;
ALTER TABLE sign_in_challenge FORCE ROW LEVEL SECURITY;

-- An unclaimed record that sign-in by code may claim, under INT2 ruling decisions.T2-005: the person
-- is 18 or older on p_today with a birth date on record; the record is unclaimed; the number is on
-- the record as entered by someone who is a current member of the record's household; and the value
-- is neither retired from anyone (recycled, BL-004 A3) nor verified for anyone (an account, or a
-- shared texting-only number, BL-004 A4). Minors are activated only by guardian invitation (BL-003).
CREATE FUNCTION seats_auth_claimable(p_kind text, p_value text, p_today date)
RETURNS TABLE (tenant_id uuid, person_id uuid, contact_id uuid)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $body$
  SELECT c.tenant_id, c.person_id, c.contact_id
  FROM contact_point c
  JOIN people_profile p ON p.tenant_id = c.tenant_id AND p.person_id = c.person_id
  JOIN household_member subject_home ON subject_home.tenant_id = c.tenant_id
    AND subject_home.person_id = c.person_id AND subject_home.left_on IS NULL
  JOIN household_member adder_home ON adder_home.tenant_id = c.tenant_id
    AND adder_home.household_id = subject_home.household_id AND adder_home.person_id = c.added_by
    AND adder_home.left_on IS NULL AND adder_home.person_id <> c.person_id
  WHERE c.kind = p_kind AND c.value = p_value AND c.state = 'unverified' AND c.sign_in
    AND p.account_state = 'record' AND p.birth_date IS NOT NULL
    AND p.birth_date <= (p_today - interval '18 years')::date
    AND NOT EXISTS (
      SELECT 1 FROM contact_point other
      WHERE other.kind = p_kind AND other.value = p_value AND other.state IN ('retired', 'verified')
    )
$body$;

-- Issue a sign-in challenge. deliver = false means no code may be sent; the caller still gives
-- the same neutral reply. A verified sign-in value opens its owner; otherwise exactly one claimable
-- record (seats_auth_claimable) may be claimed. Retired, pending and abandoned values never match.
-- More than p_limit challenges for one value inside p_window deliver nothing.
CREATE FUNCTION seats_auth_issue_sign_in(
  p_challenge uuid, p_kind text, p_value text, p_code_hash text,
  p_now timestamptz, p_ttl interval, p_limit integer, p_window interval, p_today date
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $body$
DECLARE
  v_tenant uuid;
  v_person uuid;
  v_contact uuid;
  v_count integer;
  v_recent integer;
BEGIN
  SELECT count(*) INTO v_recent FROM sign_in_challenge
  WHERE kind = p_kind AND value = p_value AND created_at > p_now - p_window;
  SELECT c.tenant_id, c.person_id, c.contact_id INTO v_tenant, v_person, v_contact
  FROM contact_point c
  WHERE c.kind = p_kind AND c.value = p_value AND c.state = 'verified' AND c.sign_in;
  IF v_person IS NULL THEN
    SELECT count(*) INTO v_count FROM seats_auth_claimable(p_kind, p_value, p_today);
    IF v_count = 1 THEN
      SELECT x.tenant_id, x.person_id, x.contact_id INTO v_tenant, v_person, v_contact
      FROM seats_auth_claimable(p_kind, p_value, p_today) x;
    END IF;
  END IF;
  IF v_recent >= p_limit THEN
    v_person := NULL;
  END IF;
  INSERT INTO sign_in_challenge
    (challenge_id, purpose, kind, value, tenant_id, person_id, contact_id, code_hash, created_at, expires_at)
  VALUES
    (p_challenge, 'sign-in', p_kind, p_value, v_tenant, v_person, v_contact, p_code_hash, p_now, p_now + p_ttl);
  RETURN v_person IS NOT NULL;
END;
$body$;

-- Issue a challenge bound to a known tenant and person: a signed-in number change, or a sign-up
-- started from an invitation or join code. The value's current owner is not consulted here;
-- verification decides what the proven value may become. Review F11: the ward and person must be the
-- transaction's own context (set by the caller from its authenticated or link-derived result), and
-- the contact must be that person's pending number; a caller-chosen ward or person is refused.
CREATE FUNCTION seats_auth_issue_bound(
  p_challenge uuid, p_purpose text, p_kind text, p_value text, p_tenant uuid, p_person uuid,
  p_contact uuid, p_code_hash text, p_now timestamptz, p_ttl interval, p_limit integer, p_window interval
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $body$
DECLARE
  v_recent integer;
BEGIN
  IF p_purpose NOT IN ('sign-up', 'number-change') THEN
    RAISE EXCEPTION 'unsupported bound purpose %', p_purpose;
  END IF;
  IF p_tenant IS DISTINCT FROM NULLIF(current_setting('seats.tenant_id', true), '')::uuid
     OR p_person IS DISTINCT FROM NULLIF(current_setting('seats.actor_id', true), '')::uuid THEN
    RAISE EXCEPTION 'challenge ward or person does not match the transaction context';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM contact_point c
    WHERE c.tenant_id = p_tenant AND c.contact_id = p_contact AND c.person_id = p_person
      AND c.kind = p_kind AND c.value = p_value AND c.state = 'pending'
  ) THEN
    RAISE EXCEPTION 'challenge contact is not this person''s pending number';
  END IF;
  SELECT count(*) INTO v_recent FROM sign_in_challenge
  WHERE kind = p_kind AND value = p_value AND created_at > p_now - p_window;
  INSERT INTO sign_in_challenge
    (challenge_id, purpose, kind, value, tenant_id, person_id, contact_id, code_hash, created_at, expires_at)
  VALUES
    (p_challenge, p_purpose, p_kind, p_value, p_tenant, p_person, p_contact, p_code_hash, p_now, p_now + p_ttl);
  RETURN v_recent < p_limit;
END;
$body$;

-- Check a code. Consumes the challenge on success; counts every attempt; at most five attempts.
-- A challenge that opened nobody never succeeds.
CREATE FUNCTION seats_auth_verify(p_challenge uuid, p_code_hash text, p_now timestamptz)
RETURNS TABLE (purpose text, kind text, value text, tenant_id uuid, person_id uuid, contact_id uuid, value_taken boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $body$
DECLARE
  v sign_in_challenge%ROWTYPE;
BEGIN
  SELECT * INTO v FROM sign_in_challenge c WHERE c.challenge_id = p_challenge FOR UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  UPDATE sign_in_challenge c SET attempts = c.attempts + 1 WHERE c.challenge_id = p_challenge;
  IF v.consumed_at IS NOT NULL OR v.expires_at <= p_now OR v.attempts >= 5
     OR v.person_id IS NULL OR v.code_hash <> p_code_hash THEN
    RETURN;
  END IF;
  UPDATE sign_in_challenge c SET consumed_at = p_now WHERE c.challenge_id = p_challenge;
  -- Only whether the proven value already signs in someone else; never who (review F9, F11).
  RETURN QUERY SELECT v.purpose, v.kind, v.value, v.tenant_id, v.person_id, v.contact_id,
    EXISTS (SELECT 1 FROM contact_point owner_contact
            WHERE owner_contact.kind = v.kind AND owner_contact.value = v.value
              AND owner_contact.state = 'verified' AND owner_contact.sign_in
              AND owner_contact.person_id <> v.person_id);
END;
$body$;

-- BL-007 A4: when someone joining from a prepared entry proves a number that already signs in an
-- account in the same ward, record a link candidate for both sides. The owner's identity never leaves
-- the database; nothing is merged. Requires the just-consumed sign-up challenge for the context person.
CREATE FUNCTION seats_people_note_number_owner(p_challenge uuid, p_now timestamptz)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $body$
DECLARE
  v sign_in_challenge%ROWTYPE;
  v_owner uuid;
  v_link uuid := gen_random_uuid();
BEGIN
  SELECT * INTO v FROM sign_in_challenge c WHERE c.challenge_id = p_challenge;
  IF NOT FOUND OR v.purpose <> 'sign-up' OR v.consumed_at IS NULL OR v.consumed_at < p_now - interval '5 minutes'
     OR v.tenant_id IS DISTINCT FROM NULLIF(current_setting('seats.tenant_id', true), '')::uuid
     OR v.person_id IS DISTINCT FROM NULLIF(current_setting('seats.actor_id', true), '')::uuid THEN
    RETURN false;
  END IF;
  SELECT o.person_id INTO v_owner FROM contact_point o
  JOIN people_profile p ON p.tenant_id = o.tenant_id AND p.person_id = o.person_id AND p.account_state = 'claimed'
  WHERE o.tenant_id = v.tenant_id AND o.kind = v.kind AND o.value = v.value AND o.state = 'verified' AND o.sign_in
    AND o.person_id <> v.person_id;
  IF v_owner IS NULL THEN
    RETURN false;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM identity_link l WHERE l.tenant_id = v.tenant_id AND l.record_person_id = v.person_id
                   AND l.account_person_id = v_owner AND l.state IN ('proposed', 'subject-accepted')) THEN
    INSERT INTO identity_link (tenant_id, link_id, record_person_id, account_person_id, state, proposed_at)
    VALUES (v.tenant_id, v_link, v.person_id, v_owner, 'proposed', p_now);
    INSERT INTO account_notice (tenant_id, notice_id, person_id, kind, detail, created_at)
    VALUES (v.tenant_id, gen_random_uuid(), v_owner, 'link-candidate', jsonb_build_object('link_id', v_link::text), p_now);
  END IF;
  RETURN true;
END;
$body$;
REVOKE ALL ON FUNCTION seats_people_note_number_owner(uuid, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION seats_people_note_number_owner(uuid, timestamptz) TO seats_app;

-- A session for the person a just-consumed challenge proved, only when that person already holds a
-- membership in the challenge's tenant and the challenge belongs to this transaction's context.
-- Review F11: purpose 'sign-in'; or 'sign-up' only when the membership came from a consumed
-- invitation naming that person (teen activation, membership invitation, prepared entry) or an
-- accepted join request bound to them. Never a number-change challenge. Sign-in never creates
-- membership (decisions.T2-005).
CREATE FUNCTION seats_auth_open_session(p_challenge uuid, p_token_hash text, p_expires timestamptz, p_now timestamptz)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $body$
DECLARE
  v sign_in_challenge%ROWTYPE;
BEGIN
  SELECT * INTO v FROM sign_in_challenge c WHERE c.challenge_id = p_challenge;
  IF NOT FOUND OR v.person_id IS NULL OR v.consumed_at IS NULL OR v.consumed_at < p_now - interval '5 minutes' THEN
    RETURN false;
  END IF;
  IF v.tenant_id IS DISTINCT FROM NULLIF(current_setting('seats.tenant_id', true), '')::uuid
     OR v.person_id IS DISTINCT FROM NULLIF(current_setting('seats.actor_id', true), '')::uuid THEN
    RETURN false;
  END IF;
  IF v.purpose = 'sign-up' THEN
    IF NOT (
      EXISTS (SELECT 1 FROM invitation i WHERE i.tenant_id = v.tenant_id AND i.state = 'consumed'
                AND (i.subject_person_id = v.person_id
                     OR EXISTS (SELECT 1 FROM enrollment_entry e WHERE e.tenant_id = v.tenant_id AND e.invitation_id = i.invitation_id
                                  AND e.subject_person_id = v.person_id AND e.state = 'accepted')))
      OR EXISTS (SELECT 1 FROM join_request r WHERE r.tenant_id = v.tenant_id AND r.person_id = v.person_id AND r.state = 'accepted')
    ) THEN
      RETURN false;
    END IF;
  ELSIF v.purpose <> 'sign-in' THEN
    RETURN false;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM membership m WHERE m.tenant_id = v.tenant_id AND m.person_id = v.person_id) THEN
    RETURN false;
  END IF;
  INSERT INTO auth_session (session_id, person_id, tenant_id, token_hash, expires_at)
  VALUES (gen_random_uuid(), v.person_id, v.tenant_id, p_token_hash, p_expires);
  RETURN true;
END;
$body$;

-- Sign-out (BL-004 G2): ends exactly the session whose raw token the caller presents. Review F20: the
-- token is hashed here (a stored hash, readable by the app role today, is not enough), and the session
-- must belong to the transaction's own ward and person, which the route sets from authenticating that
-- same token. The app role has no DELETE grant on auth_session (review F2).
-- Note for D13: seats_app can still SELECT auth_session.token_hash through the foundation grant; with
-- authentication behind a definer function that grant could be dropped.
CREATE FUNCTION seats_auth_end_session(p_token text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $body$
DECLARE
  v_count integer;
BEGIN
  DELETE FROM auth_session s
  WHERE s.token_hash = encode(digest(p_token, 'sha256'), 'hex')
    AND s.tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid
    AND s.person_id = NULLIF(current_setting('seats.actor_id', true), '')::uuid;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count = 1;
END;
$body$;
REVOKE ALL ON FUNCTION seats_auth_end_session(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION seats_auth_end_session(text) TO seats_app;

REVOKE ALL ON FUNCTION seats_auth_claimable(text, text, date) FROM PUBLIC;
REVOKE ALL ON FUNCTION seats_auth_issue_sign_in(uuid, text, text, text, timestamptz, interval, integer, interval, date) FROM PUBLIC;
REVOKE ALL ON FUNCTION seats_auth_issue_bound(uuid, text, text, text, uuid, uuid, uuid, text, timestamptz, interval, integer, interval) FROM PUBLIC;
REVOKE ALL ON FUNCTION seats_auth_verify(uuid, text, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION seats_auth_open_session(uuid, text, timestamptz, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION seats_auth_issue_sign_in(uuid, text, text, text, timestamptz, interval, integer, interval, date) TO seats_app;
GRANT EXECUTE ON FUNCTION seats_auth_issue_bound(uuid, text, text, text, uuid, uuid, uuid, text, timestamptz, interval, integer, interval) TO seats_app;
GRANT EXECUTE ON FUNCTION seats_auth_verify(uuid, text, timestamptz) TO seats_app;
GRANT EXECUTE ON FUNCTION seats_auth_open_session(uuid, text, timestamptz, timestamptz) TO seats_app;

-- Open an invitation by its token before any tenant context exists. Returns routing metadata only:
-- no inviter or subject names. Every unusable outcome looks the same to the caller.
CREATE FUNCTION seats_people_open_invitation(p_token_hash text)
RETURNS TABLE (tenant_id uuid, invitation_id uuid, purpose text, subject_person_id uuid, state text, expires_at timestamptz, inviter_id uuid)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $body$
  SELECT i.tenant_id, i.invitation_id, i.purpose, i.subject_person_id, i.state, i.expires_at, i.inviter_id
  FROM invitation i WHERE i.token_hash = p_token_hash
$body$;
REVOKE ALL ON FUNCTION seats_people_open_invitation(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION seats_people_open_invitation(text) TO seats_app;

-- Every join-code attempt, right or wrong, keyed by hashes of the contact and the origin (review F16,
-- contract 04: rate-limit by contact and origin in database state). Outside any tenant; reached only
-- through seats_people_join_attempt. No raw phone number or address is stored here.
CREATE TABLE join_attempt (
  attempt_id uuid PRIMARY KEY,
  contact_key text NOT NULL,
  origin_key text NOT NULL,
  matched boolean NOT NULL,
  limited boolean NOT NULL,
  created_at timestamptz NOT NULL
);
CREATE INDEX join_attempt_contact ON join_attempt (contact_key, created_at);
CREATE INDEX join_attempt_origin ON join_attempt (origin_key, created_at);
ALTER TABLE join_attempt ENABLE ROW LEVEL SECURITY;
ALTER TABLE join_attempt FORCE ROW LEVEL SECURITY;

-- Records one attempt and returns the ward only when the code matches and neither the contact nor the
-- origin has used up its allowance in the window. Wrong codes cost an attempt. Attempts for one
-- contact or one origin are serialized by transaction advisory locks, so the count and the insert
-- cannot race.
CREATE FUNCTION seats_people_join_attempt(
  p_code_hash text, p_contact_key text, p_origin_key text, p_now timestamptz,
  p_window interval, p_contact_limit integer, p_origin_limit integer
) RETURNS TABLE (tenant_id uuid, limited boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $body$
DECLARE
  v_tenant uuid;
  v_by_contact integer;
  v_by_origin integer;
  v_limited boolean;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('join-contact:' || p_contact_key, 0));
  PERFORM pg_advisory_xact_lock(hashtextextended('join-origin:' || p_origin_key, 0));
  SELECT count(*) INTO v_by_contact FROM join_attempt a WHERE a.contact_key = p_contact_key AND a.created_at > p_now - p_window;
  SELECT count(*) INTO v_by_origin FROM join_attempt a WHERE a.origin_key = p_origin_key AND a.created_at > p_now - p_window;
  v_limited := v_by_contact >= p_contact_limit OR v_by_origin >= p_origin_limit;
  IF NOT v_limited THEN
    SELECT j.tenant_id INTO v_tenant FROM join_code j WHERE j.code_hash = p_code_hash AND j.active;
  END IF;
  INSERT INTO join_attempt (attempt_id, contact_key, origin_key, matched, limited, created_at)
  VALUES (gen_random_uuid(), p_contact_key, p_origin_key, v_tenant IS NOT NULL, v_limited, p_now);
  RETURN QUERY SELECT v_tenant, v_limited;
END;
$body$;
REVOKE ALL ON FUNCTION seats_people_join_attempt(text, text, text, timestamptz, interval, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION seats_people_join_attempt(text, text, text, timestamptz, interval, integer, integer) TO seats_app;

CREATE FUNCTION seats_people_join_status(p_token_hash text)
RETURNS TABLE (tenant_id uuid, request_id uuid, state text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $body$
  SELECT r.tenant_id, r.request_id, r.state FROM join_request r WHERE r.status_token_hash = p_token_hash
$body$;

REVOKE ALL ON FUNCTION seats_people_join_status(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION seats_people_join_status(text) TO seats_app;
