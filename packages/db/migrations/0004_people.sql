-- 0004 people: WP-02 people, contacts, consent, households, guardians and entry (seat D14).
-- Landed by D13 (SEATS-R01.T2.D13, assignment SEATS-R01-INT-WP02-A1) from the reviewed
-- packages/domain/people/sql/proposed-people.sql at WP-02 f143569 (git blob
-- ae0c6b4bd7484c18fb58a6250f621c77e199e631, review RV0137). Everything below this header is that
-- file byte for byte: no composite-key or ordering change was needed.
--
-- Every tenant-owned table has tenant_id, composite keys and FORCE ROW LEVEL SECURITY
-- on the foundation's seats.tenant_id setting. The only cross-tenant reads are the
-- SECURITY DEFINER claim, number-owner, invitation and join functions at the end, which return ids only.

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

-- seats_app gets no write grant on the foundation tables person and membership (review F2; both are
-- under forced RLS since migration 0003). WP-02 writes them only through the SECURITY DEFINER functions below,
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

-- Signing in belongs to the foundation (Better Auth, phone one-time codes; INT2 ruling decisions.T2-009
-- item 1). A signed-in identity holds no ward authority until person_auth_link joins it to a person, and
-- seats_app has no grant on that table (migration 0003). WP-02 writes it only through the function below.
-- Note for D13: like the two functions above, these rely on an owner that bypasses RLS (superuser locally);
-- person and membership are now under forced RLS.

-- Claiming a record: an explicit "this is me" step after sign-in (ruling T2-009 item 2, replacing T2-005's
-- claim at sign-in). Links the identity to the person only when every condition holds:
--  * the identity's phone is verified by the foundation and equals the number on the person's record that
--    the basis names;
--  * the person is 18 or older on p_today, with a birth date on record (a teen-activation invitation:
--    14 to 17, BL-003);
--  * the person is unclaimed and has no link, and the identity is linked to nobody;
--  * the number is neither retired from anyone (recycled, BL-004 A3) nor verified for someone else (an
--    account or a shared texting-only number, BL-004 A4);
--  * one basis: (a) 'invitation': an open invitation in this ward naming the person, directly or through
--    its pending entry, with the number pending on the record; or 'join-request': an approved join
--    request bound to the person, for that number; (b) 'household-entered' (BL-002 A1): a current member
--    of the person's household entered the number on the record.
-- The ward is the transaction's context. Returns the matched contact, or NULL. It never creates or
-- upgrades a membership and never creates consent.
CREATE FUNCTION seats_people_link_identity(p_auth_user uuid, p_person uuid, p_basis text, p_ref uuid, p_today date, p_now timestamptz)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $body$
DECLARE
  v_tenant uuid := NULLIF(current_setting('seats.tenant_id', true), '')::uuid;
  v_phone text;
  v_birth date;
  v_state text;
  v_age integer;
  v_teen boolean := false;
  v_contact uuid;
BEGIN
  IF v_tenant IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT u.phone_number INTO v_phone FROM identity_user u WHERE u.id = p_auth_user AND u.phone_number_verified;
  IF v_phone IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT p.birth_date, p.account_state INTO v_birth, v_state
  FROM people_profile p WHERE p.tenant_id = v_tenant AND p.person_id = p_person FOR UPDATE;
  IF NOT FOUND OR v_state <> 'record' OR v_birth IS NULL THEN
    RETURN NULL;
  END IF;
  IF EXISTS (SELECT 1 FROM person_auth_link l WHERE l.person_id = p_person OR l.auth_user_id = p_auth_user) THEN
    RETURN NULL;
  END IF;
  IF EXISTS (SELECT 1 FROM contact_point o WHERE o.kind = 'phone' AND o.value = v_phone
               AND (o.state = 'retired' OR (o.state = 'verified' AND o.person_id <> p_person))) THEN
    RETURN NULL;
  END IF;
  IF p_basis = 'invitation' THEN
    SELECT i.purpose = 'teen-activation' INTO v_teen FROM invitation i
    WHERE i.tenant_id = v_tenant AND i.invitation_id = p_ref AND i.state = 'open' AND i.expires_at > p_now
      AND (i.subject_person_id = p_person
           OR EXISTS (SELECT 1 FROM enrollment_entry e WHERE e.tenant_id = v_tenant AND e.invitation_id = p_ref
                        AND e.subject_person_id = p_person AND e.state = 'pending'));
    IF NOT FOUND THEN
      RETURN NULL;
    END IF;
    SELECT c.contact_id INTO v_contact FROM contact_point c
    WHERE c.tenant_id = v_tenant AND c.person_id = p_person AND c.kind = 'phone' AND c.value = v_phone AND c.state = 'pending';
  ELSIF p_basis = 'join-request' THEN
    SELECT c.contact_id INTO v_contact FROM contact_point c
    JOIN join_request r ON r.tenant_id = c.tenant_id AND r.person_id = c.person_id AND r.phone = c.value
    WHERE c.tenant_id = v_tenant AND c.person_id = p_person AND c.kind = 'phone' AND c.value = v_phone AND c.state = 'pending'
      AND r.request_id = p_ref AND r.state = 'approved';
  ELSIF p_basis = 'household-entered' THEN
    SELECT c.contact_id INTO v_contact FROM contact_point c
    JOIN household_member subject_home ON subject_home.tenant_id = c.tenant_id
      AND subject_home.person_id = c.person_id AND subject_home.left_on IS NULL
    JOIN household_member adder_home ON adder_home.tenant_id = c.tenant_id
      AND adder_home.household_id = subject_home.household_id AND adder_home.person_id = c.added_by
      AND adder_home.left_on IS NULL AND adder_home.person_id <> c.person_id
    WHERE c.tenant_id = v_tenant AND c.person_id = p_person AND c.kind = 'phone' AND c.value = v_phone
      AND c.state = 'unverified' AND c.sign_in
    LIMIT 1;
  END IF;
  IF v_contact IS NULL THEN
    RETURN NULL;
  END IF;
  v_age := extract(year FROM age(p_today, v_birth))::integer;
  IF (v_teen AND (v_age < 14 OR v_age > 17)) OR (NOT v_teen AND v_age < 18) THEN
    RETURN NULL;
  END IF;
  INSERT INTO person_auth_link (person_id, auth_user_id, linked_at) VALUES (p_person, p_auth_user, p_now);
  RETURN v_contact;
END;
$body$;
REVOKE ALL ON FUNCTION seats_people_link_identity(uuid, uuid, text, uuid, date, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION seats_people_link_identity(uuid, uuid, text, uuid, date, timestamptz) TO seats_app;

-- The records an identity may claim on basis (b), for the "this is me" screen: unclaimed adult records,
-- in any ward, whose number a current household member entered and which equals the identity's verified
-- phone. Returns ward and person ids only; seats_people_link_identity repeats every check.
CREATE FUNCTION seats_people_claimable(p_auth_user uuid, p_today date)
RETURNS TABLE (tenant_id uuid, person_id uuid)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $body$
  SELECT c.tenant_id, c.person_id
  FROM identity_user u
  JOIN contact_point c ON c.kind = 'phone' AND c.value = u.phone_number AND c.state = 'unverified' AND c.sign_in
  JOIN people_profile p ON p.tenant_id = c.tenant_id AND p.person_id = c.person_id
  JOIN household_member subject_home ON subject_home.tenant_id = c.tenant_id
    AND subject_home.person_id = c.person_id AND subject_home.left_on IS NULL
  JOIN household_member adder_home ON adder_home.tenant_id = c.tenant_id
    AND adder_home.household_id = subject_home.household_id AND adder_home.person_id = c.added_by
    AND adder_home.left_on IS NULL AND adder_home.person_id <> c.person_id
  WHERE u.id = p_auth_user AND u.phone_number_verified
    AND p.account_state = 'record' AND p.birth_date IS NOT NULL
    AND p.birth_date <= (p_today - interval '18 years')::date
    AND NOT EXISTS (SELECT 1 FROM person_auth_link l WHERE l.person_id = c.person_id OR l.auth_user_id = p_auth_user)
    AND NOT EXISTS (SELECT 1 FROM contact_point o WHERE o.kind = 'phone' AND o.value = u.phone_number
                      AND (o.state = 'retired' OR (o.state = 'verified' AND o.person_id <> c.person_id)))
$body$;
REVOKE ALL ON FUNCTION seats_people_claimable(uuid, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION seats_people_claimable(uuid, date) TO seats_app;

-- Number change (ruling T2-009 item 3, BL-004 A1): the foundation verifies the new number on the
-- session's own identity; this returns that verified phone only when the identity is linked to the
-- transaction's own person. Anyone else's identity gives NULL.
CREATE FUNCTION seats_people_session_phone(p_auth_user uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $body$
  SELECT u.phone_number FROM identity_user u
  JOIN person_auth_link l ON l.auth_user_id = u.id AND l.revoked_at IS NULL
  WHERE u.id = p_auth_user AND u.phone_number_verified
    AND l.person_id = NULLIF(current_setting('seats.actor_id', true), '')::uuid
$body$;
REVOKE ALL ON FUNCTION seats_people_session_phone(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION seats_people_session_phone(uuid) TO seats_app;

-- BL-007 A4: someone joining from a prepared entry signs in with a number that already belongs to an
-- account. When that account is a claimed member of this ward, record a link candidate for both sides.
-- The owner's identity never leaves the database; nothing is merged. The record must be the subject of a
-- pending prepared entry in the transaction's ward.
CREATE FUNCTION seats_people_note_number_owner(p_auth_user uuid, p_record uuid, p_now timestamptz)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $body$
DECLARE
  v_tenant uuid := NULLIF(current_setting('seats.tenant_id', true), '')::uuid;
  v_owner uuid;
  v_link uuid := gen_random_uuid();
BEGIN
  IF v_tenant IS NULL OR NOT EXISTS (
    SELECT 1 FROM enrollment_entry e JOIN invitation i ON i.tenant_id = e.tenant_id AND i.invitation_id = e.invitation_id
    WHERE e.tenant_id = v_tenant AND e.subject_person_id = p_record AND e.state = 'pending' AND i.purpose = 'prepared-entry'
  ) THEN
    RETURN false;
  END IF;
  SELECT l.person_id INTO v_owner FROM person_auth_link l
  JOIN membership m ON m.tenant_id = v_tenant AND m.person_id = l.person_id
  JOIN people_profile p ON p.tenant_id = v_tenant AND p.person_id = l.person_id AND p.account_state = 'claimed'
  WHERE l.auth_user_id = p_auth_user AND l.revoked_at IS NULL AND l.person_id <> p_record;
  IF v_owner IS NULL THEN
    RETURN false;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM identity_link l WHERE l.tenant_id = v_tenant AND l.record_person_id = p_record
                   AND l.account_person_id = v_owner AND l.state IN ('proposed', 'subject-accepted')) THEN
    INSERT INTO identity_link (tenant_id, link_id, record_person_id, account_person_id, state, proposed_at)
    VALUES (v_tenant, v_link, p_record, v_owner, 'proposed', p_now);
    INSERT INTO account_notice (tenant_id, notice_id, person_id, kind, detail, created_at)
    VALUES (v_tenant, gen_random_uuid(), v_owner, 'link-candidate', jsonb_build_object('link_id', v_link::text), p_now);
  END IF;
  RETURN true;
END;
$body$;
REVOKE ALL ON FUNCTION seats_people_note_number_owner(uuid, uuid, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION seats_people_note_number_owner(uuid, uuid, timestamptz) TO seats_app;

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
