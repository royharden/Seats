-- PROPOSAL ONLY: INT4 must review/promote numbered migration; never applied by D29.
-- Canonical existing membership/contact/consent, no recipient-directory duplicate.
-- Numeric epochs are global monotonic BIGINT decimal strings, NOT opaque SHA digests,
-- tenant_stream, occurrence.input_version or profile.revision. Consumers fail closed
-- for NULL/unapplied epochs. Sequence never reset during restore/replay.
-- REQUIRED central synchronization helper: uses no table UPDATE privilege or
-- SECURITY DEFINER/BYPASSRLS. This single advisory mutex is a bounded initial
-- implementation choice for the one-ward readiness build, not a scale promise.
-- ALL current session/link/membership/role mutation entrypoints must take the same
-- mutex BEFORE any row locks, and hold it until commit. Do not rely on a trigger
-- taking it after UPDATE acquired a conflicting row lock. INT4 must wire/review
-- those actual upstream mutators; otherwise this proposal is NOT sufficient.
-- Worker lease verifier must acquire the SAME mutex before its lease/fact locks.
-- ALL canonical suppression/STOP/contact/consent/guardian/household/profile updates
-- must acquire it before row locks too. Final lease recheck alone is not send authority.
-- No revocation serialization is claimed until every real writer is wired/tested.
CREATE FUNCTION seats_lock_current_authority(p_session uuid,p_user uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $body$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('seats-current-authority-v1',0));
  RETURN EXISTS (SELECT 1 FROM public.identity_session s
    WHERE s.id=p_session AND s.user_id=p_user AND s.expires_at>clock_timestamp());
END;
$body$;
REVOKE ALL ON FUNCTION seats_lock_current_authority(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION seats_lock_current_authority(uuid,uuid) TO seats_app;
CREATE SEQUENCE readiness_authority_revision_seq AS bigint;
GRANT USAGE ON SEQUENCE readiness_authority_revision_seq TO seats_app;
ALTER TABLE membership ADD COLUMN revision bigint NOT NULL DEFAULT nextval('readiness_authority_revision_seq');
ALTER TABLE contact_point ADD COLUMN revision bigint NOT NULL DEFAULT nextval('readiness_authority_revision_seq');
ALTER TABLE text_consent ADD COLUMN revision bigint NOT NULL DEFAULT nextval('readiness_authority_revision_seq');

-- INVOKER trigger preserves actual RLS/role restrictions. Meaningful upstream changes,
-- including expiry/authority/verified contact/state, bump; caller cannot select an epoch.
CREATE FUNCTION readiness_bump_authority_revision() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $body$
BEGIN
  IF TG_OP = 'INSERT' OR (to_jsonb(NEW) - 'revision') IS DISTINCT FROM (to_jsonb(OLD) - 'revision') THEN
    NEW.revision := nextval('public.readiness_authority_revision_seq');
  ELSE
    NEW.revision := OLD.revision;
  END IF;
  RETURN NEW;
END;
$body$;
REVOKE ALL ON FUNCTION readiness_bump_authority_revision() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION readiness_bump_authority_revision() TO seats_app;
CREATE TRIGGER membership_readiness_revision BEFORE INSERT OR UPDATE ON membership
  FOR EACH ROW EXECUTE FUNCTION readiness_bump_authority_revision();
CREATE TRIGGER contact_readiness_revision BEFORE INSERT OR UPDATE ON contact_point
  FOR EACH ROW EXECUTE FUNCTION readiness_bump_authority_revision();
CREATE TRIGGER consent_readiness_revision BEFORE INSERT OR UPDATE ON text_consent
  FOR EACH ROW EXECUTE FUNCTION readiness_bump_authority_revision();

-- Explicit leader-selected audience for a new occurrence. Does not create a
-- membership/driver eligibility, fake request, or second event truth table.
CREATE TABLE occurrence_member_grant (
  tenant_id uuid NOT NULL,
  occurrence_id uuid NOT NULL,
  person_id uuid NOT NULL,
  granted_by uuid NOT NULL,
  granted_at timestamptz NOT NULL,
  revoked_at timestamptz,
  revoked_by uuid REFERENCES person(person_id),
  revision bigint NOT NULL DEFAULT nextval('readiness_authority_revision_seq'),
  PRIMARY KEY(tenant_id,occurrence_id,person_id),
  FOREIGN KEY(tenant_id,occurrence_id) REFERENCES occurrence(tenant_id,occurrence_id) ON DELETE CASCADE,
  FOREIGN KEY(tenant_id,person_id) REFERENCES membership(tenant_id,person_id) ON DELETE CASCADE,
  FOREIGN KEY(granted_by) REFERENCES person(person_id)
);
ALTER TABLE occurrence_member_grant ENABLE ROW LEVEL SECURITY;
ALTER TABLE occurrence_member_grant FORCE ROW LEVEL SECURITY;
CREATE POLICY occurrence_grant_read ON occurrence_member_grant FOR SELECT TO seats_app
  USING(tenant_id=NULLIF(current_setting('seats.tenant_id',true),'')::uuid);
CREATE POLICY occurrence_grant_insert ON occurrence_member_grant FOR INSERT TO seats_app
  WITH CHECK(tenant_id=NULLIF(current_setting('seats.tenant_id',true),'')::uuid
    AND granted_by=NULLIF(current_setting('seats.actor_id',true),'')::uuid
    AND EXISTS(SELECT 1 FROM membership m WHERE m.tenant_id=occurrence_member_grant.tenant_id
      AND m.person_id=granted_by AND 'super-leader'=ANY(m.capabilities)));
CREATE POLICY occurrence_grant_update ON occurrence_member_grant FOR UPDATE TO seats_app
  USING(tenant_id=NULLIF(current_setting('seats.tenant_id',true),'')::uuid
    AND EXISTS(SELECT 1 FROM membership m WHERE m.tenant_id=occurrence_member_grant.tenant_id
      AND m.person_id=NULLIF(current_setting('seats.actor_id',true),'')::uuid AND 'super-leader'=ANY(m.capabilities)))
  WITH CHECK(tenant_id=NULLIF(current_setting('seats.tenant_id',true),'')::uuid
    AND EXISTS(SELECT 1 FROM membership m WHERE m.tenant_id=occurrence_member_grant.tenant_id
      AND m.person_id=NULLIF(current_setting('seats.actor_id',true),'')::uuid AND 'super-leader'=ANY(m.capabilities)));
GRANT SELECT,INSERT,UPDATE ON occurrence_member_grant TO seats_app;
CREATE TRIGGER occurrence_audience_revision BEFORE INSERT OR UPDATE ON occurrence_member_grant
  FOR EACH ROW EXECUTE FUNCTION readiness_bump_authority_revision();

-- NULL means unattested/unknown; never silently default missionary=false.
ALTER TABLE people_profile ADD COLUMN full_time_missionary boolean;
ALTER TABLE people_profile ADD COLUMN missionary_recorded_at timestamptz;
ALTER TABLE people_profile ADD COLUMN missionary_recorded_by uuid REFERENCES person(person_id);
ALTER TABLE people_profile ADD CONSTRAINT missionary_fact_attribution CHECK (
  (full_time_missionary IS NULL AND missionary_recorded_at IS NULL AND missionary_recorded_by IS NULL)
  OR (full_time_missionary IS NOT NULL AND missionary_recorded_at IS NOT NULL
    AND missionary_recorded_by IS NOT NULL AND missionary_recorded_by = person_id)
);
-- Append-only, attributed self-attestation audit. No sensitive values/phone/DOB.
CREATE TABLE people_self_fact_audit (
  tenant_id uuid NOT NULL,
  audit_id uuid NOT NULL DEFAULT gen_random_uuid(),
  person_id uuid NOT NULL,
  actor_id uuid NOT NULL CHECK (actor_id = person_id),
  kind text NOT NULL CHECK (kind = 'missionary-self-attested'),
  profile_revision integer NOT NULL CHECK (profile_revision >= 1),
  recorded_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, audit_id),
  FOREIGN KEY (tenant_id, person_id) REFERENCES people_profile(tenant_id, person_id)
);
ALTER TABLE people_self_fact_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE people_self_fact_audit FORCE ROW LEVEL SECURITY;
CREATE POLICY self_fact_audit_read ON people_self_fact_audit FOR SELECT TO seats_app
  USING (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid
    AND actor_id = NULLIF(current_setting('seats.actor_id', true), '')::uuid);
CREATE POLICY self_fact_audit_append ON people_self_fact_audit FOR INSERT TO seats_app
  WITH CHECK (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid
    AND actor_id = NULLIF(current_setting('seats.actor_id', true), '')::uuid);
GRANT SELECT, INSERT ON people_self_fact_audit TO seats_app;
CREATE FUNCTION readiness_audit_self_fact() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $body$
BEGIN
  INSERT INTO public.people_self_fact_audit(tenant_id, person_id, actor_id, kind, profile_revision, recorded_at)
    VALUES(NEW.tenant_id, NEW.person_id, NEW.missionary_recorded_by,
      'missionary-self-attested', NEW.revision, NEW.missionary_recorded_at);
  RETURN NEW;
END;
$body$;
REVOKE ALL ON FUNCTION readiness_audit_self_fact() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION readiness_audit_self_fact() TO seats_app;
CREATE TRIGGER people_profile_self_fact_audit AFTER UPDATE OF full_time_missionary, missionary_recorded_at ON people_profile
  FOR EACH ROW WHEN (NEW.full_time_missionary IS NOT NULL
    AND (NEW.full_time_missionary IS DISTINCT FROM OLD.full_time_missionary
      OR NEW.missionary_recorded_at IS DISTINCT FROM OLD.missionary_recorded_at))
  EXECUTE FUNCTION readiness_audit_self_fact();
-- Worker lease/purpose schema is D33/INT4-owned, not invented here. Worker access
-- needs a separate least-privilege current-purpose function and no member fallback.
-- Review must verify actual membership-grant SECURITY DEFINER owner can invoke
-- epoch sequence/trigger under its existing rights. No membership UPDATE grant,
-- new privileged role, RLS exception or SECURITY DEFINER function added here.
