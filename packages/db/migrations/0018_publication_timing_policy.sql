-- Add DATA to the existing canonical context. Legacy rows remain absent; only
-- a separately authorized privileged provisioner may install a qualified tuple.
-- No policy values, acceptance, defaults, backfill, grants or roles are created.
ALTER TABLE public.dispatch_planning_context
  ADD COLUMN timing_policy_revision text,
  ADD COLUMN timing_policy_source_ref text,
  ADD COLUMN timing_policy_authority_ref text,
  ADD COLUMN timing_policy_qualification text,
  ADD COLUMN timing_ready_before_ms bigint,
  ADD COLUMN timing_ready_after_ms bigint,
  ADD COLUMN timing_validity_grace_ms bigint,
  ADD COLUMN timing_effective_from timestamptz,
  ADD COLUMN timing_effective_to timestamptz,
  ADD CONSTRAINT dispatch_planning_context_timing_policy_tuple_ck CHECK (
    num_nonnulls(timing_policy_revision,timing_policy_source_ref,timing_policy_authority_ref,
      timing_policy_qualification,timing_ready_before_ms,timing_ready_after_ms,
      timing_validity_grace_ms,timing_effective_from,timing_effective_to)=0
    OR (
      num_nonnulls(timing_policy_revision,timing_policy_source_ref,timing_policy_authority_ref,
        timing_policy_qualification,timing_ready_before_ms,timing_ready_after_ms,
        timing_validity_grace_ms,timing_effective_from,timing_effective_to)=9
      AND btrim(timing_policy_revision)<>''
      AND btrim(timing_policy_source_ref)<>''
      AND btrim(timing_policy_authority_ref)<>''
      AND timing_policy_qualification IN ('synthetic-fixture','accepted-configuration')
      AND timing_ready_before_ms BETWEEN 0 AND 9007199254740991
      AND timing_ready_after_ms BETWEEN 0 AND 9007199254740991
      AND timing_validity_grace_ms BETWEEN 0 AND 9007199254740991
      -- Numeric addition avoids overflow even for invalid attempted bigint input.
      AND timing_ready_before_ms::numeric+timing_ready_after_ms::numeric BETWEEN 1 AND 9007199254740991
      AND isfinite(timing_effective_from) AND isfinite(timing_effective_to)
      AND timing_effective_from<timing_effective_to
    )
  );
-- Existing forced tenant RLS and SELECT-only application provisioning boundary
-- are inherited unchanged. The current reader/normalizer supports only the
-- explicit synthetic-fixture profile; storing a label grants no authority.
