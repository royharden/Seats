/** Producer-side historical submission facts for actual persisted-diff classification.
 * This is not worker purpose, delivery/read acknowledgement, or permission for a new notice.
 * Runs inside the producer's already-authorized caller Tx; no pool, role switch or SQL install.
 */
import type { Tx } from "@seats/db";

export interface PriorPublicationNoticeKey {
  tenantId: string; occurrenceId: string; sourceOutboxId: string; planId: string;
  planRevision: string; occurrenceRevision: string; recipientPersonId: string;
  recipientAudience: "driver" | "requester"; direction: "outbound" | "return";
  aboutPersonIds: readonly string[]; assignmentIds: readonly string[];
}
export interface PriorPublicationProducerAuthority {
  /** Actual ORIGINAL producer request/current purpose under its canonical mutex/locks,
   * same private module/Tx/target. Never implement with a worker lease or capability DTO.
   */
  requireCurrentProducer(tx: Tx, key: Readonly<PriorPublicationNoticeKey>): Promise<void>;
}
export type PriorPublicationSubmission =
  | { kind: "unknown"; reason: "missing_or_ambiguous" | "unconfirmed_submission" | "lineage_mismatch" }
  | { kind: "known_submission"; status: "provider_accepted" | "delivered";
      key: Readonly<PriorPublicationNoticeKey>; intentId: string; attemptId: string; clientRef: string;
      providerSid: string; contactRevision: string; consentRevision: string; recipientAuthorityRevision: string;
      observedAt: string };
type Row = Record<string, unknown>;
const uuid = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);
const decimal = (v: unknown): v is string => typeof v === "string" && /^[1-9]\d*$/.test(v);
const validIds = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.every(uuid) && new Set(v).size === v.length;
const sameIds = (a: unknown, b: readonly string[]): boolean => validIds(a) && a.length === b.length && [...a].sort().every((id, i) => id === [...b].sort()[i]);
const object = (v: unknown): v is Row => !!v && typeof v === "object" && !Array.isArray(v);
const sameParams = (a: unknown, b: unknown) => object(a) && object(b) && Object.keys(a).length === Object.keys(b).length
  && Object.keys(a).every(k => typeof a[k] === "string" && a[k] === b[k]);
const pin = (v: unknown, expected: string) => typeof v === "number" && Number.isSafeInteger(v) && v >= 1 && String(v) === expected;
const unknown = (reason: "missing_or_ambiguous" | "unconfirmed_submission" | "lineage_mismatch"): PriorPublicationSubmission => ({ kind: "unknown", reason });

export async function readPriorPublicationSubmission(tx: Tx, submitted: PriorPublicationNoticeKey,
  authority: PriorPublicationProducerAuthority): Promise<PriorPublicationSubmission> {
  const key: Readonly<PriorPublicationNoticeKey> = Object.freeze({
    tenantId: submitted.tenantId, occurrenceId: submitted.occurrenceId, sourceOutboxId: submitted.sourceOutboxId,
    planId: submitted.planId, planRevision: submitted.planRevision, occurrenceRevision: submitted.occurrenceRevision,
    recipientPersonId: submitted.recipientPersonId, recipientAudience: submitted.recipientAudience, direction: submitted.direction,
    aboutPersonIds: Object.freeze([...submitted.aboutPersonIds]), assignmentIds: Object.freeze([...submitted.assignmentIds]),
  });
  if (typeof authority?.requireCurrentProducer !== "function"
    || ![key.tenantId, key.occurrenceId, key.sourceOutboxId, key.planId, key.recipientPersonId].every(uuid)
    || !decimal(key.planRevision) || !decimal(key.occurrenceRevision) || !validIds(key.aboutPersonIds) || !validIds(key.assignmentIds)
    || !["driver", "requester"].includes(key.recipientAudience) || !["outbound", "return"].includes(key.direction))
    throw new Error("Current producer prior-notice selection unavailable");
  await authority.requireCurrentProducer(tx, key); // canonical authority BEFORE message row locks
  const result = await readSubmission(tx, key);
  // Every nonthrowing outcome crosses the same post-read authority boundary, including unknown.
  // SQL failures propagate directly: do not run an authority query in an aborted transaction.
  await authority.requireCurrentProducer(tx, key);
  return result;
}

async function readSubmission(tx: Tx, key: Readonly<PriorPublicationNoticeKey>): Promise<PriorPublicationSubmission> {
  const rows = await tx.query<Row>(`SELECT n.tenant_id::text,n.occurrence_id::text,n.outbox_id::text,n.plan_id::text,
    n.recipient_person_id::text,n.recipient_audience,n.logical_key,n.purpose,n.template,n.template_version,n.locale,
    n.params AS notice_params,n.contact_revision,n.consent_revision,n.recipient_authority_revision,
    p.plan_revision::text,q.occurrence_revision::text,q.previous_plan_revision::text,
    b.intent AS outbox_intent,b.payload->>'eventType' AS event_type,b.payload->>'messagingPurpose' AS messaging_purpose,
    b.payload->>'tenantId' AS payload_tenant,b.payload->>'outboxId' AS payload_outbox,
    b.payload->>'occurrenceId' AS payload_occurrence,b.payload->>'planId' AS payload_plan,
    b.payload->>'planRevision' AS payload_plan_revision,b.payload->>'occurrenceRevision' AS payload_occurrence_revision,
    b.payload->>'recipientPersonId' AS payload_recipient,b.payload->>'recipientAudience' AS payload_audience,
    b.payload->>'recipientKind' AS payload_recipient_kind,b.payload->'assignmentIds' AS payload_assignments,b.payload->>'assignmentId' AS payload_assignment,
    b.payload->'permittedPersonIds' AS payload_recipients,b.payload->'aboutPersonIds' AS payload_subjects,
    b.payload->'displayedSubjectIds' AS payload_displayed_subjects,b.payload->'params' AS payload_params,
    b.payload->>'logicalKey' AS payload_logical_key,b.payload->>'template' AS payload_template,
    b.payload->>'templateVersion' AS payload_template_version,b.payload->>'locale' AS payload_locale,
    b.payload->>'contactRevision' AS payload_contact_revision,b.payload->>'consentRevision' AS payload_consent_revision,
    b.payload->>'recipientAuthorityRevision' AS payload_recipient_authority_revision,
    b.payload->>'purpose' AS payload_purpose,b.payload->>'changeClass' AS change_class,
    i.intent_id::text,i.state AS intent_state,i.source_outbox_id::text AS intent_source,i.plan_id::text AS intent_plan,
    i.occurrence_id::text AS intent_occurrence,i.recipient_person_id::text AS intent_recipient,
    i.logical_key AS intent_logical_key,i.purpose AS intent_purpose,i.delivery_class,i.template_id,i.template_version AS intent_template_version,
    i.params AS intent_params,i.revision_pins,i.pinned_locale,i.subject_revision AS intent_subject_revision,
    a.attempt_id::text,a.intent_id::text AS attempt_intent,a.client_ref::text,a.provider_sid,a.state AS attempt_state,
    current_setting('seats.tenant_id',true) AS context_tenant,current_setting('transaction_isolation') AS isolation
    FROM dispatch_publication_notice n JOIN domain_outbox b ON b.tenant_id=n.tenant_id AND b.outbox_id=n.outbox_id
    JOIN dispatch_plan p ON p.tenant_id=n.tenant_id AND p.occurrence_id=n.occurrence_id AND p.plan_id=n.plan_id
    JOIN dispatch_proposal q ON q.tenant_id=p.tenant_id AND q.occurrence_id=p.occurrence_id AND q.proposal_id=p.proposal_id
    JOIN message_intent i ON i.tenant_id=n.tenant_id AND i.source_outbox_id=n.outbox_id
    JOIN delivery_attempt a ON a.tenant_id=i.tenant_id AND a.intent_id=i.intent_id
    WHERE n.tenant_id=$1::uuid AND n.occurrence_id=$2::uuid AND n.outbox_id=$3::uuid AND n.plan_id=$4::uuid
      AND n.recipient_person_id=$5::uuid AND n.recipient_audience=$6
    FOR SHARE OF i,a`, [key.tenantId, key.occurrenceId, key.sourceOutboxId, key.planId, key.recipientPersonId, key.recipientAudience]);
  // Missing is unknown, NOT a proof that this person has never received an assignment.
  if (rows.length !== 1) return unknown("missing_or_ambiguous");
  const row = rows[0]!;
  if ((row.intent_state !== "provider_accepted" && row.intent_state !== "delivered")
    || row.attempt_state !== row.intent_state || typeof row.provider_sid !== "string" || !row.provider_sid.trim())
    return unknown("unconfirmed_submission");
  const fields: [unknown, unknown][] = [[row.tenant_id, key.tenantId], [row.context_tenant, key.tenantId], [row.isolation, "read committed"],
    [row.occurrence_id, key.occurrenceId], [row.outbox_id, key.sourceOutboxId], [row.plan_id, key.planId],
    [row.plan_revision, key.planRevision], [row.occurrence_revision, key.occurrenceRevision],
    [row.recipient_person_id, key.recipientPersonId], [row.recipient_audience, key.recipientAudience],
    [row.payload_tenant, key.tenantId], [row.payload_outbox, key.sourceOutboxId], [row.payload_occurrence, key.occurrenceId],
    [row.payload_plan, key.planId], [row.payload_plan_revision, key.planRevision], [row.payload_occurrence_revision, key.occurrenceRevision],
    [row.payload_recipient, key.recipientPersonId], [row.payload_audience, key.recipientAudience],
    [row.payload_recipient_kind, "member"], [row.payload_logical_key, row.logical_key], [row.payload_template, row.template],
    [row.payload_template_version, row.template_version], [row.payload_locale, row.locale],
    [row.payload_contact_revision, row.contact_revision], [row.payload_consent_revision, row.consent_revision],
    [row.payload_recipient_authority_revision, row.recipient_authority_revision],
    [row.outbox_intent, "messaging.dispatch"], [row.event_type, "dispatch.publication_notice"], [row.messaging_purpose, "messaging.dispatch"],
    [row.intent_source, key.sourceOutboxId], [row.intent_plan, key.planId], [row.intent_occurrence, key.occurrenceId],
    [row.intent_recipient, key.recipientPersonId], [row.attempt_intent, row.intent_id], [row.intent_logical_key, row.logical_key],
    [row.intent_purpose, row.purpose], [row.payload_purpose, row.purpose], [row.template_id, row.template], [row.pinned_locale, row.locale]];
  const expectedClass = row.purpose === "assignment" ? "first_assignment" : row.purpose === "changed_assignment"
    && (row.change_class === "changed_pickup" || row.change_class === "other_plan_change") ? row.change_class : null;
  const pins = row.revision_pins;
  const payloadAssignments = row.payload_assignments === null ? [] : validIds(row.payload_assignments) ? [...row.payload_assignments] : null;
  if (payloadAssignments === null || (row.payload_assignment !== null && !uuid(row.payload_assignment))) return unknown("lineage_mismatch");
  if (row.payload_assignment !== null) payloadAssignments.push(row.payload_assignment as string);
  if (fields.some(([a, b]) => a !== b) || !uuid(row.intent_id) || !uuid(row.attempt_id) || !uuid(row.client_ref)
    || typeof row.logical_key !== "string" || !row.logical_key.trim() || !expectedClass || row.delivery_class !== expectedClass
    || (row.purpose === "assignment" && row.change_class !== null)
    || !["en", "es", "pt-BR"].includes(String(row.locale)) || !decimal(row.template_version)
    || !pin(row.intent_template_version, row.template_version)
    || row.template !== (key.recipientAudience === "driver" ? "driver-assignment.v1" : "rider-assignment.v1")
    || !object(row.notice_params) || row.notice_params.leg !== key.direction
    || typeof row.previous_plan_revision !== "string" || !/^(0|[1-9]\d*)$/.test(row.previous_plan_revision)
    || BigInt(row.previous_plan_revision) + 1n !== BigInt(key.planRevision) || !pin(row.intent_subject_revision, key.planRevision)
    || !sameParams(row.notice_params, row.intent_params) || !sameParams(row.notice_params, row.payload_params)
    || !sameIds(row.payload_recipients, [key.recipientPersonId]) || !sameIds(row.payload_subjects, key.aboutPersonIds)
    || !sameIds(row.payload_displayed_subjects, key.aboutPersonIds)
    || !sameIds([...new Set(payloadAssignments)], key.assignmentIds)
    || !decimal(row.contact_revision) || !decimal(row.consent_revision) || !decimal(row.recipient_authority_revision)
    || !object(pins) || !pin(pins.occurrence, key.occurrenceRevision) || !pin(pins.plan, key.planRevision)
    || !pin(pins.contact, row.contact_revision) || !pin(pins.consent, row.consent_revision) || !pin(pins.recipientAuthority, row.recipient_authority_revision))
    return unknown("lineage_mismatch");
  const links = await tx.query<Row>(`SELECT l.assignment_id::text,l.plan_id::text,l.plan_revision::text,p.plan_revision::text AS actual_plan_revision,r.direction,
    r.driver_person_id::text FROM dispatch_notice_assignment l
    JOIN dispatch_assignment_leg a ON a.tenant_id=l.tenant_id AND a.assignment_id=l.assignment_id
      AND a.route_id=l.route_id AND a.occurrence_id=$3::uuid
    JOIN dispatch_route r ON r.tenant_id=a.tenant_id AND r.route_id=a.route_id AND r.occurrence_id=a.occurrence_id
      AND r.direction=a.direction AND r.plan_id=l.plan_id
    JOIN dispatch_plan p ON p.tenant_id=r.tenant_id AND p.occurrence_id=r.occurrence_id AND p.plan_id=r.plan_id
    WHERE l.tenant_id=$1::uuid AND l.source_outbox_id=$2::uuid ORDER BY l.assignment_id`,
  [key.tenantId, key.sourceOutboxId, key.occurrenceId]);
  const subjects = await tx.query<Row>(`SELECT person_id::text FROM dispatch_notice_subject
    WHERE tenant_id=$1::uuid AND source_outbox_id=$2::uuid ORDER BY person_id`, [key.tenantId, key.sourceOutboxId]);
  if (!sameIds(links.map(link => link.assignment_id), key.assignmentIds)
    || !sameIds(subjects.map(subject => subject.person_id), key.aboutPersonIds)
    || links.some(link => link.direction !== key.direction || !uuid(link.plan_id) || !decimal(link.plan_revision)
      || link.actual_plan_revision !== link.plan_revision
      || BigInt(link.plan_revision) > BigInt(key.planRevision)
      || (link.plan_revision === key.planRevision && link.plan_id !== key.planId)
      || (row.purpose === "assignment" && (link.plan_id !== key.planId || link.plan_revision !== key.planRevision))
      || (key.recipientAudience === "driver" && link.driver_person_id !== key.recipientPersonId)))
    return unknown("lineage_mismatch");
  const times = await tx.query<{ at: string }>("SELECT clock_timestamp()::text AS at");
  if (times.length !== 1 || typeof times[0]?.at !== "string" || !Number.isFinite(Date.parse(times[0].at)))
    throw new Error("Current producer announcement clock unavailable");
  return Object.freeze({ kind: "known_submission", status: row.intent_state, key,
    intentId: row.intent_id, attemptId: row.attempt_id, clientRef: row.client_ref, providerSid: row.provider_sid,
    contactRevision: row.contact_revision, consentRevision: row.consent_revision,
    recipientAuthorityRevision: row.recipient_authority_revision, observedAt: times[0].at });
}
