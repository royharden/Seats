-- PLACEHOLDER proposed schema for WP-06 messaging (standing-orders addition 006 item 3).
-- Not a migration. Applied only to the seats-d06 lead database (scratch databases in tests) after
-- packages/db/migrations. After review the Integrator routes it to D13 for a numbered migration.
-- Tenant-scoped, composite keys, FORCE RLS on the foundation's seats.tenant_id.

-- PLACEHOLDER for WP-02's recipient status (@seats/consent recipientStatus/usableContact, D14 note
-- D14-wp02-read-interface-001.md (c)/(d), not yet integrated). Only what the dispatcher rechecks.
CREATE TABLE recipient_placeholder (
  tenant_id uuid NOT NULL,
  person_id uuid NOT NULL,
  phone text,
  status text NOT NULL CHECK (status IN ('receiving', 'consent absent', 'opted out', 'consent disputed', 'language needed')),
  locale text CHECK (locale IN ('en', 'es', 'pt-BR')),
  companionship_routed boolean NOT NULL DEFAULT false,
  PRIMARY KEY (tenant_id, person_id),
  FOREIGN KEY (tenant_id, person_id) REFERENCES membership (tenant_id, person_id)
);

-- PLACEHOLDER for WP-10's ward switches (`scope.switches`, BL-058): stop all texts for the ward.
CREATE TABLE ward_text_switch_placeholder (
  tenant_id uuid PRIMARY KEY REFERENCES tenant (tenant_id),
  stop_all boolean NOT NULL,
  changed_at timestamptz NOT NULL
);

-- One outgoing text the application intends. Atomic with the domain change that produced it (via
-- the domain outbox); delivery is not. The dispatcher rechecks everything here right before sending.
CREATE TABLE message_intent (
  tenant_id uuid NOT NULL,
  intent_id uuid NOT NULL,
  logical_key text NOT NULL,
  supersede_key text,
  purpose text NOT NULL,
  delivery_class text NOT NULL CHECK (delivery_class IN (
    'routine', 'cancellation', 'changed_pickup', 'other_plan_change', 'first_assignment'
  )),
  recipient_person_id uuid NOT NULL,
  template_id text NOT NULL,
  template_version integer NOT NULL CHECK (template_version >= 1),
  params jsonb NOT NULL,
  occurrence_id uuid,
  subject_revision integer NOT NULL CHECK (subject_revision >= 0),
  -- NULL is legacy; new Sunday intents pin occurrence/plan/contact and require a current-facts port.
  revision_pins jsonb,
  pinned_locale text CHECK (pinned_locale IN ('en', 'es', 'pt-BR')),
  -- Null only for classes that never expire (cancellations and assignments, BL-042 A4).
  expires_at timestamptz,
  due_at timestamptz NOT NULL,
  state text NOT NULL CHECK (state IN (
    'pending', 'held_quiet', 'submitting', 'provider_accepted', 'delivered', 'definite_failure', 'ambiguous',
    'expired_undelivered', 'suppressed_opt_out', 'suppressed_stop_all', 'suppressed_no_consent',
    'suppressed_language', 'superseded', 'companionship_routed'
  )),
  segment_count integer,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, intent_id),
  UNIQUE (tenant_id, logical_key),
  FOREIGN KEY (tenant_id, recipient_person_id) REFERENCES membership (tenant_id, person_id),
  CHECK ((expires_at IS NULL) = (delivery_class IN ('cancellation', 'first_assignment')))
);

-- One submission attempt. A lease prevents two dispatchers sending the same intent; a lost response
-- leaves the attempt 'ambiguous' until a callback or provider lookup reconciles it, never a blind resend.
CREATE TABLE delivery_attempt (
  tenant_id uuid NOT NULL,
  attempt_id uuid NOT NULL,
  intent_id uuid NOT NULL,
  client_ref uuid NOT NULL UNIQUE,
  provider_sid text UNIQUE,
  lease_owner text NOT NULL,
  lease_until timestamptz NOT NULL,
  state text NOT NULL CHECK (state IN ('submitting', 'provider_accepted', 'delivered', 'definite_failure', 'ambiguous')),
  started_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, attempt_id),
  FOREIGN KEY (tenant_id, intent_id) REFERENCES message_intent (tenant_id, intent_id)
);

-- Provider status callbacks, deduplicated. A callback may arrive before the send response; it is
-- kept and correlated by sid later. An older status never downgrades a newer one.
CREATE TABLE provider_event (
  tenant_id uuid NOT NULL,
  event_id text NOT NULL,
  provider_sid text NOT NULL,
  status text NOT NULL CHECK (status IN ('accepted', 'delivered', 'undelivered', 'failed')),
  provider_time timestamptz NOT NULL,
  received_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, event_id)
);

-- Inbound texts, deduplicated by provider message sid, with the trusted receipt time stored before
-- interpretation. The body is kept for the needs-human item (BL-044 A3).
-- PLACEHOLDER: encryption of the body at rest belongs to WP-11; the table is RLS-scoped meanwhile.
CREATE TABLE inbound_message (
  tenant_id uuid NOT NULL,
  message_sid text NOT NULL,
  contact_hash text NOT NULL,
  sender_person_id uuid,
  body text NOT NULL,
  received_at timestamptz NOT NULL,
  outcome text CHECK (outcome IN (
    'opted_out', 'opted_in', 'help', 'wrong_number', 'needs_human', 'replied_without_words', 'neutral_unknown', 'interpreted'
  )),
  PRIMARY KEY (tenant_id, message_sid),
  FOREIGN KEY (tenant_id, sender_person_id) REFERENCES membership (tenant_id, person_id)
);

-- Carrier and application suppressions per contact (`consent.release_words`, BL-044). Keyed by a hash
-- of the number, never the number. Only the person's own START lifts a carrier opt-out.
-- PLACEHOLDER: the contact hash is a plain SHA-256 until WP-11's keyed hashing.
CREATE TABLE text_suppression (
  tenant_id uuid NOT NULL,
  contact_hash text NOT NULL,
  reason text NOT NULL CHECK (reason IN ('carrier_opt_out', 'wrong_number')),
  started_at timestamptz NOT NULL,
  lifted_at timestamptz,
  source_message_sid text,
  PRIMARY KEY (tenant_id, contact_hash, reason, started_at)
);

-- Consent events limited to texts (BL-044 A4). PLACEHOLDER: WP-02 owns consent records; these are
-- messaging's own STOP/START facts until a write interface exists.
CREATE TABLE text_consent_event (
  tenant_id uuid NOT NULL,
  event_id uuid NOT NULL,
  contact_hash text NOT NULL,
  person_id uuid,
  kind text NOT NULL CHECK (kind IN ('stop', 'start')),
  source_message_sid text NOT NULL,
  recorded_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, event_id)
);

-- Messaging exceptions for leaders (call actions). The exceptions board (WP-07) reads these.
CREATE TABLE messaging_exception (
  tenant_id uuid NOT NULL,
  item_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN (
    'delivery_uncertain', 'undelivered', 'expired_undelivered', 'opted_out', 'stop_all_held', 'needs_human',
    'wrong_number', 'replied_without_words'
  )),
  person_id uuid,
  intent_id uuid,
  message_sid text,
  created_at timestamptz NOT NULL,
  resolved_at timestamptz,
  resolved_by uuid,
  PRIMARY KEY (tenant_id, item_id),
  CHECK ((resolved_at IS NULL) = (resolved_by IS NULL))
);
CREATE UNIQUE INDEX messaging_exception_one_open_per_intent ON messaging_exception (tenant_id, kind, intent_id)
  WHERE resolved_at IS NULL AND intent_id IS NOT NULL;

-- A phoned outcome is a fact of its own (BL-042 A2): actor, channel and result, never a fake receipt.
CREATE TABLE phoned_outcome (
  tenant_id uuid NOT NULL,
  outcome_id uuid NOT NULL,
  intent_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  channel text NOT NULL CHECK (channel IN ('phone', 'in_person')),
  result text NOT NULL CHECK (result IN ('reached', 'no_answer', 'left_message', 'wrong_number')),
  recorded_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, outcome_id),
  FOREIGN KEY (tenant_id, intent_id) REFERENCES message_intent (tenant_id, intent_id),
  FOREIGN KEY (tenant_id, actor_id) REFERENCES membership (tenant_id, person_id)
);

ALTER TABLE recipient_placeholder ENABLE ROW LEVEL SECURITY;
ALTER TABLE recipient_placeholder FORCE ROW LEVEL SECURITY;
ALTER TABLE ward_text_switch_placeholder ENABLE ROW LEVEL SECURITY;
ALTER TABLE ward_text_switch_placeholder FORCE ROW LEVEL SECURITY;
ALTER TABLE message_intent ENABLE ROW LEVEL SECURITY;
ALTER TABLE message_intent FORCE ROW LEVEL SECURITY;
ALTER TABLE delivery_attempt ENABLE ROW LEVEL SECURITY;
ALTER TABLE delivery_attempt FORCE ROW LEVEL SECURITY;
ALTER TABLE provider_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE provider_event FORCE ROW LEVEL SECURITY;
ALTER TABLE inbound_message ENABLE ROW LEVEL SECURITY;
ALTER TABLE inbound_message FORCE ROW LEVEL SECURITY;
ALTER TABLE text_suppression ENABLE ROW LEVEL SECURITY;
ALTER TABLE text_suppression FORCE ROW LEVEL SECURITY;
ALTER TABLE text_consent_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE text_consent_event FORCE ROW LEVEL SECURITY;
ALTER TABLE messaging_exception ENABLE ROW LEVEL SECURITY;
ALTER TABLE messaging_exception FORCE ROW LEVEL SECURITY;
ALTER TABLE phoned_outcome ENABLE ROW LEVEL SECURITY;
ALTER TABLE phoned_outcome FORCE ROW LEVEL SECURITY;

CREATE POLICY recipient_placeholder_isolation ON recipient_placeholder
  USING (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid);
CREATE POLICY ward_text_switch_placeholder_isolation ON ward_text_switch_placeholder
  USING (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid);
CREATE POLICY message_intent_isolation ON message_intent
  USING (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid);
CREATE POLICY delivery_attempt_isolation ON delivery_attempt
  USING (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid);
CREATE POLICY provider_event_isolation ON provider_event
  USING (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid);
CREATE POLICY inbound_message_isolation ON inbound_message
  USING (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid);
CREATE POLICY text_suppression_isolation ON text_suppression
  USING (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid);
CREATE POLICY text_consent_event_isolation ON text_consent_event
  USING (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid);
CREATE POLICY messaging_exception_isolation ON messaging_exception
  USING (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid);
CREATE POLICY phoned_outcome_isolation ON phoned_outcome
  USING (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid);

GRANT SELECT ON recipient_placeholder, ward_text_switch_placeholder TO seats_app;
GRANT SELECT, INSERT, UPDATE ON message_intent, delivery_attempt, inbound_message, text_suppression, messaging_exception TO seats_app;
GRANT SELECT, INSERT ON provider_event, text_consent_event, phoned_outcome TO seats_app;
