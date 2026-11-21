-- Storage 19 tables that 0021 reads. No prompt, inbound_message, or message body.
-- State vocabulary and provider_sid nullability are recorded as open questions.
CREATE TABLE public.message_intent (
  tenant_id uuid NOT NULL,
  intent_id uuid NOT NULL,
  state text NOT NULL,
  source_outbox_id uuid NOT NULL,
  plan_id uuid NOT NULL,
  occurrence_id uuid NOT NULL,
  recipient_person_id uuid NOT NULL,
  logical_key text NOT NULL,
  purpose text NOT NULL,
  delivery_class text NOT NULL,
  template_id text NOT NULL,
  template_version integer NOT NULL,
  params jsonb NOT NULL CHECK (jsonb_typeof(params) = 'object'),
  revision_pins jsonb NOT NULL,
  pinned_locale text,
  subject_revision integer NOT NULL,
  assignment_id uuid,
  PRIMARY KEY (tenant_id, intent_id)
);

CREATE TABLE public.delivery_attempt (
  tenant_id uuid NOT NULL,
  attempt_id uuid NOT NULL,
  intent_id uuid NOT NULL,
  client_ref text,
  provider_sid text,
  state text NOT NULL,
  PRIMARY KEY (tenant_id, attempt_id),
  FOREIGN KEY (tenant_id, intent_id) REFERENCES public.message_intent (tenant_id, intent_id)
);

ALTER TABLE public.message_intent ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.message_intent FORCE ROW LEVEL SECURITY;
ALTER TABLE public.delivery_attempt ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.delivery_attempt FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.message_intent FROM PUBLIC;
REVOKE ALL ON public.delivery_attempt FROM PUBLIC;
