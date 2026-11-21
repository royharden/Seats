-- D33/D35 integration views ONLY; apply after BOTH reviewed messaging readiness and late proposals.
-- No default-definer view owner bypass: caller needs actual reviewed receiver/worker tenant context.
-- Pre-context reads deliberately return no rows; INT4 must wire verified receiving scope first.
CREATE VIEW seats_late_verified_ingress WITH (security_invoker=true) AS
SELECT i.inbound_id,i.tenant_id,i.sender_person_id AS person_id,i.received_at,
  (i.adapter_kind='synthetic-hmac-v1') AS signature_verified,
  (c.state='verified' AND c.sign_in AND c.person_id=i.sender_person_id
    AND c.revision=i.contact_revision AND pp.account_state='claimed' AND 'member'=ANY(m.capabilities)) AS sender_binding_current,
  NOT EXISTS(SELECT 1 FROM text_suppression s WHERE s.tenant_id=i.tenant_id AND s.contact_hash=i.sender_token
    AND s.lifted_at IS NULL) AS stop_precedence_allows_command,
  p.prompt_id,p.revision::integer AS prompt_revision,i.receiver_id,i.body_digest,i.contact_revision,
  p.occurrence_id,'YES'::text AS reply_kind
FROM messaging_ingress i
CROSS JOIN LATERAL jsonb_array_elements(i.prompt_snapshot) original
JOIN messaging_prompt p ON p.tenant_id=i.tenant_id AND p.prompt_id=(original->>'prompt_id')::uuid
  AND p.revision=(original->>'revision')::bigint AND p.kind='insertion_offer'
  AND p.occurrence_id=(original->>'occurrence_id')::uuid AND p.context_digest=original->>'context_digest'
  AND p.offer_binding=original->'offer_binding'
JOIN contact_point c ON c.tenant_id=i.tenant_id AND c.contact_id=i.sender_contact_id
JOIN people_profile pp ON pp.tenant_id=i.tenant_id AND pp.person_id=i.sender_person_id
JOIN membership m ON m.tenant_id=i.tenant_id AND m.person_id=i.sender_person_id
WHERE i.classification='yes' AND i.outcome IN ('pending','processed') AND jsonb_array_length(i.prompt_snapshot)=1
  AND original->>'kind'='insertion_offer' AND p.person_id=i.sender_person_id
  AND p.revision BETWEEN 1 AND 2147483647 AND p.closed_at IS NULL AND p.expires_at>clock_timestamp();
-- Bare YES can never choose the first of several original prompts. D35 also checks ALL CURRENT
-- sender prompts via the view below and revalidates own-offer/versions/route under actual locks.

CREATE VIEW seats_late_actionable_prompt WITH (security_invoker=true) AS
SELECT p.tenant_id,p.person_id,p.occurrence_id,p.prompt_id,
  CASE WHEN p.kind='insertion_offer' AND l.offer_id IS NOT NULL THEN 'insertion' ELSE 'other-yes' END AS kind,
  l.offer_id,coalesce(l.version,0) AS offer_version,coalesce(l.input_version,0) AS input_version,
  coalesce(l.progress_version,0) AS progress_version,coalesce(l.occurrence_revision,0) AS occurrence_revision,
  (p.closed_at IS NULL AND p.issued_at<=clock_timestamp() AND p.expires_at>clock_timestamp()
    AND (p.kind<>'insertion_offer' OR l.status IN ('targeted','farm_out'))) AS actionable
FROM messaging_prompt p LEFT JOIN late_offer l ON l.tenant_id=p.tenant_id AND l.prompt_id=p.prompt_id
  AND l.prompt_revision=p.revision AND l.occurrence_id=p.occurrence_id
  AND l.offer_id=(p.offer_binding->>'offerId')::uuid AND l.version=(p.offer_binding->>'offerVersion')::integer
  AND l.input_version=(p.offer_binding->>'inputVersion')::integer
  AND l.progress_version=(p.offer_binding->>'progressVersion')::integer;
GRANT SELECT ON seats_late_verified_ingress,seats_late_actionable_prompt TO seats_app,seats_worker;
