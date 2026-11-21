/**
 * Outgoing texts (BL-042, contract 03 "Outbound message contract", ADR-0005) over Postgres.
 *
 * An intent is written atomically with the domain change that caused it; delivery is not exactly-once.
 * Right before submitting, the dispatcher rechecks supersession, expiry, the ward stop-all switch, the
 * recipient's current status and carrier suppression, the template for the recipient's language, and
 * quiet hours by delivery class. It commits its claim (a leased attempt) before contacting the provider,
 * records the provider's answer in a second transaction, and treats a lost response as "delivery
 * uncertain": reconciled from a callback or a provider lookup, never blindly resent. An older callback
 * never downgrades a newer status.
 * Decided facts: `clock.quiet_hours`, `rule.late_yes_before_cutoff` (quiet-hours classes), `scope.switches`
 * (stop all texts wins over every app text, cancellations included), `rule.undelivered_ask` (a call action,
 * never a moved deadline), `access.driver_text` (no address, phone or entry code in a text).
 */
import { randomUUID } from "node:crypto";
import { setTransactionContext, withTransaction, type Tx } from "@seats/db";
import { type Locale } from "@seats/i18n";
import { publicationParamsValid, renderPublicationMessage } from "./publication-render.ts";
import type { AuthorizedContext, Clock } from "@seats/shared";
import type { Pool } from "pg";
import { isQuiet, nextQuietOpening, type ProviderSubmissionWitness, type ProviderResourceReceipt,
  type RecipientSource, type SmsProvider } from "./support.ts";
import type { MessagingAccess } from "./ingress-repository.ts";
import type { CanonicalPublicationOrigin, PublicationOriginSource } from "./publication-notice.ts";
import { publicationDisclosureValid } from "./publication-disclosure.ts";

/** One actual source-specific lease/source reader. Never a tenant-wide worker capability. */
export interface PublicationDispatchScope { sourceOutboxId: string; origins: PublicationOriginSource }
/** A filter supplied by the private actual job/attempt resolver. This is not a
 * permission DTO: the real access/SQL root must bind it to its own live lease. */
export interface ReconciliationScope { attemptId: string; sourceOutboxId: string }

export const WORKER_CAPABILITY = "messaging_worker";

/** Required real same-Tx policy reader and keyed suppression identity, supplied by bootstrap. */
export interface DeliverySafety {
  /** Explicit trusted app origin from runtime config; required for assignment SMS links. */
  publicBaseUrl?: string;
  stopAll(tx: Tx, authorized: AuthorizedContext): Promise<boolean>;
  contactToken(tenantId: string, phone: string): string;
}

export type DeliveryClass = "routine" | "cancellation" | "changed_pickup" | "other_plan_change" | "first_assignment";

const HELD_IN_QUIET: ReadonlySet<DeliveryClass> = new Set(["routine", "other_plan_change", "first_assignment"]);

export interface RevisionPins {
  occurrence: number;
  plan: number;
  contact: number;
  consent?: number;
  recipientAuthority?: number;
}

/** PROVISIONAL current-facts port. Real calendar/plan/contact adapters must lock/recheck in this Tx. */
export interface MessageRevisionSource {
  /** active means authorized for THIS purpose/class; current cancellation notices survive a cancelled ride. */
  current(tx: Tx, authorized: AuthorizedContext, occurrenceId: string, personId: string, purpose: string, deliveryClass: DeliveryClass): Promise<(RevisionPins & { active: boolean }) | null>;
}

export interface IntentInput {
  /** Exact causing publication lineage; cancellation uses assignment + plan revision. */
  sourceOutboxId?: string;
  planId?: string;
  assignmentId?: string;
  logicalKey: string;
  supersedeKey?: string;
  purpose: string;
  deliveryClass: DeliveryClass;
  recipientPersonId: string;
  templateId: string;
  templateVersion?: number;
  params: Record<string, string | number>;
  occurrenceId?: string;
  subjectRevision: number;
  revisionPins?: RevisionPins;
  locale?: Locale;
  /** Required for every class except cancellations and first assignments, which never expire (BL-042 A4). */
  expiresAt?: Date;
  dueAt: Date;
}

/** Records one intent; idempotent by logical key (the same key returns the existing intent). */
export async function enqueueIntent(
  tx: Tx,
  authorized: AuthorizedContext,
  input: IntentInput,
  clock: Clock,
): Promise<{ intentId: string; created: boolean }> {
  const neverExpires = input.deliveryClass === "cancellation" || input.deliveryClass === "first_assignment";
  if (neverExpires !== (input.expiresAt === undefined)) {
    throw new Error(`${input.deliveryClass} ${neverExpires ? "never expires" : "needs an expiry"}`);
  }
  const now = clock.now().toISOString();
  const intentId = randomUUID();
  const inserted = await tx.query<{ intent_id: string }>(
    `INSERT INTO message_intent
       (tenant_id, intent_id, logical_key, supersede_key, purpose, delivery_class, recipient_person_id, template_id,
        template_version, params, occurrence_id, subject_revision, expires_at, due_at, state, created_at, updated_at, revision_pins, pinned_locale,
        source_outbox_id,plan_id,assignment_id)
     VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7::uuid, $8, $16, $9::jsonb, $10::uuid, $11, $12::timestamptz, $13::timestamptz,
             'pending', $14::timestamptz, $14::timestamptz, $15::jsonb, $17,$18::uuid,$19::uuid,$20::uuid)
     ON CONFLICT (tenant_id, logical_key) DO NOTHING
     RETURNING intent_id::text`,
    [
      authorized.tenantId,
      intentId,
      input.logicalKey,
      input.supersedeKey ?? null,
      input.purpose,
      input.deliveryClass,
      input.recipientPersonId,
      input.templateId,
      JSON.stringify(input.params),
      input.occurrenceId ?? null,
      input.subjectRevision,
      input.expiresAt?.toISOString() ?? null,
      input.dueAt.toISOString(),
      now,
      input.revisionPins ? JSON.stringify(input.revisionPins) : null,
      input.templateVersion ?? 1,
      input.locale ?? null,
      input.sourceOutboxId ?? null,
      input.planId ?? null,
      input.assignmentId ?? null,
    ],
  );
  if (inserted[0]) {
    return { intentId: inserted[0].intent_id, created: true };
  }
  const existing = await tx.query<{ intent_id: string }>(
    "SELECT intent_id::text FROM message_intent WHERE tenant_id = $1::uuid AND logical_key = $2",
    [authorized.tenantId, input.logicalKey],
  );
  if (!existing[0]) throw new Error("Existing message intent is unavailable");
  return { intentId: existing[0].intent_id, created: false };
}

/** Call in the cancellation/replacement transaction, before inserting the correction notice.
 * Sent/uncertain attempts retain history; they require a distinct correction, never retroactive erasure.
 */
export async function supersedeAssignmentNotices(tx: Tx, tenantId: string, assignmentId: string, olderThanPlanRevision: number) {
  if (!Number.isSafeInteger(olderThanPlanRevision) || olderThanPlanRevision < 1) throw new Error("Invalid replacement plan revision");
  return tx.query<{ intent_id: string }>(
    `UPDATE message_intent SET state='superseded',updated_at=clock_timestamp()
     WHERE tenant_id=$1::uuid AND assignment_id=$2::uuid AND subject_revision < $3
       AND state IN ('pending','held_quiet') RETURNING intent_id::text`,
    [tenantId,assignmentId,olderThanPlanRevision],
  );
}

interface IntentRow extends Record<string, unknown> {
  logical_key: string;
  plan_id: string | null;
  source_outbox_id: string | null;
  intent_id: string;
  supersede_key: string | null;
  delivery_class: DeliveryClass;
  recipient_person_id: string;
  template_id: string;
  template_version: number;
  purpose: string;
  params: Record<string, string | number>;
  subject_revision: number;
  expires_at: Date | null;
  state: string;
  occurrence_id: string | null;
  revision_pins: RevisionPins | null;
  pinned_locale: Locale | null;
}

async function openException(tx: Tx, tenantId: string, kind: string, refs: { personId?: string; intentId?: string; messageSid?: string }, at: string) {
  await tx.query(
    `INSERT INTO messaging_exception (tenant_id, item_id, kind, person_id, intent_id, message_sid, created_at)
     VALUES ($1::uuid, $2::uuid, $3, $4::uuid, $5::uuid, $6, $7::timestamptz)
     ON CONFLICT DO NOTHING`,
    [tenantId, randomUUID(), kind, refs.personId ?? null, refs.intentId ?? null, refs.messageSid ?? null, at],
  );
}

async function setState(tx: Tx, tenantId: string, intentId: string, state: string, at: string, extra = "", params: unknown[] = []) {
  await tx.query(
    `UPDATE message_intent SET state = $3, updated_at = $4::timestamptz${extra} WHERE tenant_id = $1::uuid AND intent_id = $2::uuid`,
    [tenantId, intentId, state, at, ...params],
  );
}

export type DispatchDecision =
  | { intentId: string; outcome: "superseded" | "expired_undelivered" | "suppressed_stop_all" | "suppressed_opt_out" | "suppressed_no_consent" | "suppressed_language" | "companionship_routed" }
  | { intentId: string; outcome: "held_quiet"; until: string }
  | { intentId: string; outcome: "claimed"; attemptId: string; clientRef: string; to: string; body: string; witness?: ProviderSubmissionWitness };

/**
 * One locked decision for one due intent (first transaction). A claim commits a leased attempt before
 * any provider call is made.
 */
export async function decideIntent(
  tx: Tx,
  authorized: AuthorizedContext,
  intentId: string,
  now: Date,
  safety: DeliverySafety,
  recipients: RecipientSource,
  leaseOwner = "dispatcher",
  revisions?: MessageRevisionSource,
  clock?: Clock,
  publication?: PublicationDispatchScope,
): Promise<DispatchDecision | null> {
  const tenantId = authorized.tenantId;
  let at = now.toISOString();
  // Canonical mutex/source authority BEFORE the first protected intent row lock.
  let origin: CanonicalPublicationOrigin | null = publication
    ? await publication.origins.lockCurrent(tx, authorized, publication.sourceOutboxId) : null;
  if (publication && !origin) throw new Error("Current publication dispatch authority unavailable");
  const rows = await tx.query<IntentRow>(
    `SELECT intent_id::text,logical_key,plan_id::text, supersede_key, delivery_class, recipient_person_id::text, template_id, template_version, purpose, params, subject_revision,
            expires_at, state, occurrence_id::text, revision_pins, pinned_locale, source_outbox_id::text
     FROM message_intent
     WHERE tenant_id = $1::uuid AND intent_id = $2::uuid AND state IN ('pending', 'held_quiet') AND due_at <= $3::timestamptz
       AND ($4::uuid IS NULL OR source_outbox_id=$4::uuid)
     FOR UPDATE SKIP LOCKED`,
    [tenantId, intentId, at, publication?.sourceOutboxId ?? null],
  );
  const intent = rows[0];
  if (!intent) {
    return null;
  }
  const proveSource = (current: CanonicalPublicationOrigin | null) => {
    if (!intent.source_outbox_id) {
      if (publication) throw new Error("Publication intent lost its causing source");
      return;
    }
    if (!publication || intent.source_outbox_id !== publication.sourceOutboxId || !current
      || current.sourceOutboxId !== intent.source_outbox_id || current.tenantId !== tenantId
      || current.recipientPersonId !== intent.recipient_person_id || current.occurrenceId !== intent.occurrence_id
      || current.logicalKey !== intent.logical_key || current.planId !== intent.plan_id
      || current.template !== intent.template_id || Number(current.templateVersion) !== intent.template_version
      || current.purpose !== intent.purpose || current.locale !== intent.pinned_locale
      || !current.currentRecipient || current.currentRecipient.personId !== current.recipientPersonId
      || current.currentRecipient.locale !== current.locale || !/^\+[1-9]\d{6,14}$/.test(current.currentRecipient.phone)
      || current.currentRecipient.contactRevision !== current.contactRevision
      || current.currentRecipient.consentRevision !== current.consentRevision
      || current.currentRecipient.recipientAuthorityRevision !== current.recipientAuthorityRevision
      || Number(current.planRevision) !== intent.subject_revision || !intent.revision_pins
      || Number(current.occurrenceRevision) !== intent.revision_pins.occurrence
      || Number(current.planRevision) !== intent.revision_pins.plan
      || Number(current.contactRevision) !== intent.revision_pins.contact
      || Number(current.consentRevision) !== intent.revision_pins.consent
      || Number(current.recipientAuthorityRevision) !== intent.revision_pins.recipientAuthority
      || !publicationParamsValid(current.params) || !publicationParamsValid(intent.params)
      || JSON.stringify(Object.entries(current.params).sort()) !== JSON.stringify(Object.entries(intent.params).sort())
      || (current.expiresAt === null ? intent.expires_at !== null : new Date(current.expiresAt).getTime() !== new Date(intent.expires_at!).getTime())
      || !publicationDisclosureValid(current, safety.publicBaseUrl)) throw new Error("Current publication source/intent binding unavailable");
  };
  proveSource(origin);
  if (intent.source_outbox_id) {
    const held=await tx.query("SELECT 1 FROM late_notice_hold WHERE tenant_id=$1::uuid AND outbox_id=$2::uuid",[tenantId,intent.source_outbox_id]);
    if(held.length) {
      await setState(tx,tenantId,intentId,"superseded",at);
      return {intentId,outcome:"superseded"};
    }
  }
  // Scheduled/publication messages fail closed when their current-facts adapter is absent or stale.
  // NULL pins identify legacy intents, whose original recipient/supersession checks still apply.
  if (intent.revision_pins) {
    const pins = intent.revision_pins;
    const current = revisions && intent.occurrence_id
      ? await revisions.current(tx, authorized, intent.occurrence_id, intent.recipient_person_id, intent.purpose, intent.delivery_class)
      : null;
    const keys = ["occurrence", "plan", "contact", "consent", "recipientAuthority"] as const;
    if (!current?.active || [pins.occurrence, pins.plan, pins.contact].some((value) => !Number.isSafeInteger(value) || value < 0)
      || keys.some((key) => pins[key] !== undefined &&
      (!Number.isSafeInteger(pins[key]) || pins[key]! < 0 || current[key] !== pins[key]))) {
      await setState(tx, tenantId, intentId, "superseded", at);
      return { intentId, outcome: "superseded" };
    }
  }
  // A current-facts lock may have waited past expiry or into quiet hours. Sample again after locks.
  now = clock?.now() ?? now;
  at = now.toISOString();
  // BL-042 G1: a newer revision of the same notice wins; the older one is never sent.
  if (intent.supersede_key) {
    const newer = await tx.query(
      `SELECT 1 FROM message_intent WHERE tenant_id = $1::uuid AND supersede_key = $2 AND subject_revision > $3 LIMIT 1`,
      [tenantId, intent.supersede_key, intent.subject_revision],
    );
    if (newer.length > 0) {
      await setState(tx, tenantId, intent.intent_id, "superseded", at);
      return { intentId, outcome: "superseded" };
    }
  }
  // BL-042 A4: a time-limited text past its deliver-by becomes "expired undelivered".
  if (intent.expires_at && new Date(intent.expires_at).getTime() <= now.getTime()) {
    await setState(tx, tenantId, intent.intent_id, "expired_undelivered", at);
    await openException(tx, tenantId, "expired_undelivered", { personId: intent.recipient_person_id, intentId }, at);
    return { intentId, outcome: "expired_undelivered" };
  }
  // BL-042 A5: stop all texts holds every app text, a cancellation included; it shows on the call list.
  if (await safety.stopAll(tx,authorized)) {
    await setState(tx, tenantId, intent.intent_id, "suppressed_stop_all", at);
    await openException(tx, tenantId, "stop_all_held", { personId: intent.recipient_person_id, intentId }, at);
    return { intentId, outcome: "suppressed_stop_all" };
  }
  // Source-backed publications use this Tx's actual canonical contact. A generic
  // recipient directory/current-person port cannot substitute another phone.
  const contact = origin?.currentRecipient;
  const recipient = publication && contact ? { ...contact, status:"receiving" as const,companionshipRouted:false,
    contactRevision:Number(contact.contactRevision) } : await recipients.forPerson(tx, tenantId, intent.recipient_person_id);
  if (recipient.personId !== intent.recipient_person_id || (intent.revision_pins && recipient.contactRevision !== intent.revision_pins.contact)
    || (intent.pinned_locale && recipient.locale !== intent.pinned_locale)) {
    await setState(tx, tenantId, intentId, "superseded", at);
    return { intentId, outcome: "superseded" };
  }
  if (recipient.companionshipRouted) {
    await setState(tx, tenantId, intent.intent_id, "companionship_routed", at);
    return { intentId, outcome: "companionship_routed" };
  }
  const suppressed =
    recipient.phone !== null &&
    (
      await tx.query(
        "SELECT 1 FROM text_suppression WHERE tenant_id = $1::uuid AND contact_hash = $2 AND lifted_at IS NULL LIMIT 1",
        [tenantId, safety.contactToken(tenantId, recipient.phone)],
      )
    ).length > 0;
  // BL-042 A3: an opted-out phone is intended, not sent.
  if (recipient.status === "opted out" || suppressed) {
    await setState(tx, tenantId, intent.intent_id, "suppressed_opt_out", at);
    await openException(tx, tenantId, "opted_out", { personId: intent.recipient_person_id, intentId }, at);
    return { intentId, outcome: "suppressed_opt_out" };
  }
  if (recipient.status !== "receiving" && recipient.status !== "language needed") {
    await setState(tx, tenantId, intent.intent_id, "suppressed_no_consent", at);
    return { intentId, outcome: "suppressed_no_consent" };
  }
  const rendered = recipient.locale && recipient.status === "receiving" ? renderPublicationMessage(intent.template_id, recipient.locale, intent.params, safety.publicBaseUrl, intent.template_version) : null;
  // BL-042 A3: a missing language template fails closed to the language choice.
  if (!rendered || rendered.version !== intent.template_version || !recipient.phone) {
    await setState(tx, tenantId, intent.intent_id, "suppressed_language", at);
    return { intentId, outcome: "suppressed_language" };
  }
  // BL-042 G2: routine texts, other plan changes and first assignments wait for 07:30, then send once.
  const zone = await tx.query<{ timezone: string }>("SELECT timezone FROM tenant WHERE tenant_id = $1::uuid", [tenantId]);
  const timeZone = zone[0]?.timezone;
  if (!timeZone) throw new Error("Current ward timezone unavailable");
  // Recipient/contact, suppression and timezone reads can themselves wait. The last sample must
  // follow ALL current eligibility reads, not only the revision-source lock above.
  now = clock?.now() ?? now;
  at = now.toISOString(); // Invalid trusted clocks fail closed, before claim/provider work.
  if (intent.expires_at && new Date(intent.expires_at).getTime() <= now.getTime()) {
    await setState(tx, tenantId, intent.intent_id, "expired_undelivered", at);
    await openException(tx, tenantId, "expired_undelivered", { personId: intent.recipient_person_id, intentId }, at);
    return { intentId, outcome: "expired_undelivered" };
  }
  if (HELD_IN_QUIET.has(intent.delivery_class) && isQuiet(now, timeZone)) {
    const until = nextQuietOpening(now, timeZone).toISOString();
    await setState(tx, tenantId, intent.intent_id, "held_quiet", at, ", due_at = $5::timestamptz", [until]);
    return { intentId, outcome: "held_quiet", until };
  }
  // Atomic final row claim: the real DB clock may cross a boundary even during this final query.
  // Zero rows leave the intent retryable for the next current decision, with NO delivery attempt.
  // Current-facts adapters must retain their same-Tx locks; SQL/RLS/concurrent revocation proof is
  // still required on the actual adopted schema. A SQL recorder cannot certify these predicates.
  if (publication) {
    origin = await publication.origins.lockCurrent(tx, authorized, publication.sourceOutboxId);
    proveSource(origin); // relationships/STOP/source/lease re-read after every eligibility wait
    if (origin?.currentRecipient?.phone !== recipient.phone) throw new Error("Publication contact changed before claim");
  }
  const claimed = await tx.query<{ intent_id: string }>(
    `UPDATE message_intent SET state = 'submitting', updated_at = clock_timestamp(), segment_count = $3
     WHERE tenant_id = $1::uuid AND intent_id = $2::uuid AND state IN ('pending', 'held_quiet')
       AND ($5::uuid IS NULL OR source_outbox_id=$5::uuid)
       AND due_at <= clock_timestamp() AND (expires_at IS NULL OR expires_at > clock_timestamp())
       AND (delivery_class NOT IN ('routine', 'other_plan_change', 'first_assignment')
         OR ((clock_timestamp() AT TIME ZONE $4)::time >= time '07:30'
           AND (clock_timestamp() AT TIME ZONE $4)::time < time '21:00'))
       AND EXISTS (SELECT 1 FROM ward_messaging_policy w
         WHERE w.tenant_id = message_intent.tenant_id AND w.stop_all = false)
       AND NOT EXISTS (SELECT 1 FROM late_notice_hold h
         WHERE h.tenant_id=message_intent.tenant_id AND h.outbox_id=message_intent.source_outbox_id)
     RETURNING intent_id::text`,
    [tenantId, intentId, rendered.segmentCount, timeZone, publication?.sourceOutboxId ?? null],
  );
  if (claimed.length !== 1 || claimed[0]?.intent_id !== intentId) return null;
  const attemptId = randomUUID();
  const clientRef = randomUUID();
  await tx.query(
    `INSERT INTO delivery_attempt (tenant_id, attempt_id, intent_id, client_ref, lease_owner, lease_until, state, started_at, updated_at)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6::timestamptz + interval '5 minutes', 'submitting', $6::timestamptz, $6::timestamptz)`,
    [tenantId, attemptId, intentId, clientRef, leaseOwner, at],
  );
  return { intentId, outcome: "claimed", attemptId, clientRef, to: recipient.phone, body: rendered.text };
}

const RANK: Record<string, number> = { submitting: 0, ambiguous: 1, provider_accepted: 2, definite_failure: 3, delivered: 4 };

async function databaseObservationTime(tx: Tx): Promise<string> {
  const rows = await tx.query<{ at: string }>("SELECT clock_timestamp()::text AS at");
  const at = rows[0]?.at;
  if (rows.length !== 1 || typeof at !== "string" || !Number.isFinite(Date.parse(at))) throw new Error("Database observation clock unavailable");
  return at; // Preserve the database's timestamp precision; never substitute app now.
}

function storedWitness(row: { submission_witness_version: string | null; submission_witness_key_id: string | null; submission_witness_mac: string | null }): ProviderSubmissionWitness | null {
  return row.submission_witness_version === "v1" && typeof row.submission_witness_key_id === "string"
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(row.submission_witness_key_id)
    && typeof row.submission_witness_mac === "string" && /^[0-9a-f]{64}$/.test(row.submission_witness_mac)
    ? { version: "v1", keyId: row.submission_witness_key_id, mac: row.submission_witness_mac } : null;
}

/** Serialize callback persistence with SID association, including callbacks before a send response. */
async function lockProviderSid(tx: Tx, tenantId: string, sid: string): Promise<void> {
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))", [`messaging:${tenantId}:${sid}`]);
}

async function attemptState(tx: Tx, tenantId: string, attemptId: string, intentId: string): Promise<string> {
  const rows = await tx.query<{ state: string }>(
    "SELECT state FROM delivery_attempt WHERE tenant_id = $1::uuid AND attempt_id = $2::uuid AND intent_id = $3::uuid",
    [tenantId, attemptId, intentId],
  );
  if (!rows[0]) {
    throw new Error("messaging attempt is unavailable");
  }
  return rows[0].state;
}

/** Applies a delivery status to an attempt and its intent, never downgrading (delivered is final). */
async function applyStatus(tx: Tx, tenantId: string, attemptId: string, intentId: string, status: string, at: string): Promise<boolean> {
  const current = await tx.query<{ state: string }>(
    "SELECT state FROM delivery_attempt WHERE tenant_id = $1::uuid AND attempt_id = $2::uuid AND intent_id = $3::uuid FOR UPDATE",
    [tenantId, attemptId, intentId],
  );
  const from = current[0]?.state;
  if (!from) {
    return false;
  }
  if ((RANK[status] ?? 0) <= (RANK[from] ?? 0) || from === "delivered") {
    return false;
  }
  await tx.query("UPDATE delivery_attempt SET state = $3, updated_at = $4::timestamptz WHERE tenant_id = $1::uuid AND attempt_id = $2::uuid", [
    tenantId,
    attemptId,
    status,
    at,
  ]);
  await setState(tx, tenantId, intentId, status, at);
  if (status === "definite_failure") {
    await openException(tx, tenantId, "undelivered", { intentId }, at);
  }
  // A provider status is not an authorized leader resolution. Existing call work remains open;
  // its resolver must satisfy the schema's paired resolved_at/resolved_by constraint.
  return true;
}

const EVENT_STATUS: Record<string, string> = { accepted: "provider_accepted", delivered: "delivered", undelivered: "definite_failure", failed: "definite_failure" };

/** Caller holds the tenant/SID lock; replay events that were persisted before SID association. */
async function associateProviderSid(tx: Tx, tenantId: string, attemptId: string, intentId: string, sid: string, at: string): Promise<void> {
  const associated = await tx.query(
    `UPDATE delivery_attempt SET provider_sid = $3 WHERE tenant_id = $1::uuid AND attempt_id = $2::uuid AND intent_id = $4::uuid
       AND (provider_sid IS NULL OR provider_sid=$3) RETURNING attempt_id`,
    [tenantId, attemptId, sid, intentId],
  );
  if (associated.length !== 1) throw new Error("Stored provider resource identity conflict");
  const early = await tx.query<{ status: string }>(
    "SELECT status FROM provider_event WHERE tenant_id = $1::uuid AND provider_sid = $2 ORDER BY coalesce(provider_time,received_at), event_id",
    [tenantId, sid],
  );
  for (const event of early) {
    const status = EVENT_STATUS[event.status];
    if (!status) throw new Error("Unsupported stored provider event status");
    await applyStatus(tx, tenantId, attemptId, intentId, status, at);
  }
}

/** Second transaction: the provider's answer to our submission. */
export async function recordProviderSubmitResult(
  tx: Tx,
  authorized: AuthorizedContext,
  decisionInput: Extract<DispatchDecision, { outcome: "claimed" }>,
  resultInput: Awaited<ReturnType<SmsProvider["submit"]>>,
): Promise<string> {
  if (!authorized.capabilities.includes(WORKER_CAPABILITY)) throw new Error("Provider result needs messaging worker scope");
  let decision: Pick<Extract<DispatchDecision, { outcome: "claimed" }>, "attemptId" | "intentId" | "clientRef">;
  let result: Awaited<ReturnType<SmsProvider["submit"]>>;
  try {
    decision = { attemptId: decisionInput.attemptId, intentId: decisionInput.intentId, clientRef: decisionInput.clientRef };
    if (resultInput.kind === "accepted") result = { kind: "accepted", sid: resultInput.sid };
    else if (resultInput.kind === "created") result = { kind: "created", sid: resultInput.sid, status: resultInput.status,
      providerTime: resultInput.providerTime === null ? null : new Date(resultInput.providerTime.getTime()) };
    else if (resultInput.kind === "rejected") result = { kind: "rejected", reason: resultInput.reason };
    else if (resultInput.kind === "lost_response") result = { kind: "lost_response" };
    else throw null;
  } catch { throw new Error("Provider result facts invalid"); }
  const tenantId = authorized.tenantId;
  const resourceSid = result.kind === "accepted" || result.kind === "created" ? result.sid : null;
  if (resourceSid !== null && (typeof resourceSid !== "string" || !resourceSid || resourceSid.length > 200)) throw new Error("Provider resource identity invalid");
  // SID advisory lock precedes the attempt row, matching verified callback order.
  if (resourceSid !== null) await lockProviderSid(tx, tenantId, resourceSid);
  const actual = await tx.query<{ client_ref: string; provider_sid: string | null; state: string }>(
    `SELECT client_ref::text,provider_sid,state FROM delivery_attempt
     WHERE tenant_id=$1::uuid AND attempt_id=$2::uuid AND intent_id=$3::uuid FOR UPDATE`,
    [tenantId, decision.attemptId, decision.intentId]);
  const saved = actual[0];
  if (actual.length !== 1 || !saved || saved.client_ref !== decision.clientRef
    || (resourceSid !== null && saved.provider_sid !== null && saved.provider_sid !== resourceSid)
    || (result.kind === "rejected" && saved.provider_sid !== null)
    || (saved.state === "definite_failure" && saved.provider_sid === null && resourceSid !== null)) throw new Error("Provider result does not match the saved attempt");
  const at = await databaseObservationTime(tx);
  if (result.kind === "accepted" || result.kind === "created") {
    await associateProviderSid(tx, tenantId, decision.attemptId, decision.intentId, result.sid, at);
    const status = result.kind === "accepted" ? "accepted" : result.status;
    if (status === "unknown") {
      await applyStatus(tx, tenantId, decision.attemptId, decision.intentId, "ambiguous", at);
      // SID association may already have replayed stronger verified evidence.
      // Only the remaining saved ambiguity needs new call work; existing work
      // stays open even when a callback has since established delivery.
      const current = await attemptState(tx, tenantId, decision.attemptId, decision.intentId);
      if (current === "ambiguous") {
        await openException(tx, tenantId, "delivery_uncertain", { intentId: decision.intentId }, at);
      }
      return current;
    } else if (EVENT_STATUS[status]) {
      await recordProviderEvent(tx, authorized, { eventId: `submission:${decision.attemptId}`, sid: result.sid,
        status: status as "accepted" | "delivered" | "undelivered" | "failed",
        providerTime: result.kind === "created" ? result.providerTime : null });
    } else throw new Error("Unsupported provider resource status");
    return attemptState(tx, tenantId, decision.attemptId, decision.intentId);
  }
  if (result.kind === "rejected") {
    await applyStatus(tx, tenantId, decision.attemptId, decision.intentId, "definite_failure", at);
    return attemptState(tx, tenantId, decision.attemptId, decision.intentId);
  }
  // BL-042 A1: a lost response is "delivery uncertain" with a call action, never "notified".
  if (await applyStatus(tx, tenantId, decision.attemptId, decision.intentId, "ambiguous", at)) {
    await openException(tx, tenantId, "delivery_uncertain", { intentId: decision.intentId }, at);
  }
  return attemptState(tx, tenantId, decision.attemptId, decision.intentId);
}

/**
 * Dispatches every due intent of the actor's ward: decide (and claim) in one transaction, submit to the
 * provider outside any transaction, record the answer in another.
 */
export async function dispatchDue(
  pool: Pool,
  authorized: AuthorizedContext,
  clock: Clock,
  provider: SmsProvider,
  safety: DeliverySafety,
  recipients: RecipientSource,
  revisions?: MessageRevisionSource,
  access?: MessagingAccess,
  publication?: PublicationDispatchScope,
): Promise<{ intentId: string; outcome: string }[]> {
  if (!authorized.capabilities.includes(WORKER_CAPABILITY)) {
    throw new Error("dispatch needs the messaging worker capability");
  }
  if (access && !publication) throw new Error("Source-specific publication dispatch scope required for leased dispatch");
  const now = clock.now();
  const due = await withTransaction(pool, async (tx) => {
    await setTransactionContext(tx, authorized);
    await access?.require(tx,authorized,"messaging.dispatch");
    if (publication && !await publication.origins.lockCurrent(tx,authorized,publication.sourceOutboxId))
      throw new Error("Current publication dispatch authority unavailable");
    return tx.query<{ intent_id: string }>(
      `SELECT intent_id::text FROM message_intent
       WHERE tenant_id = $1::uuid AND state IN ('pending', 'held_quiet') AND due_at <= $2::timestamptz
         AND ($3::uuid IS NULL OR source_outbox_id=$3::uuid)
       ORDER BY due_at, created_at, intent_id`,
      [authorized.tenantId, now.toISOString(), publication?.sourceOutboxId ?? null],
    );
  });
  const results: { intentId: string; outcome: string }[] = [];
  for (const { intent_id: intentId } of due) {
    const decision = await withTransaction(pool, async (tx) => {
      await setTransactionContext(tx, authorized);
      await access?.require(tx,authorized,"messaging.dispatch");
      let decision = await decideIntent(tx, authorized, intentId, clock.now(), safety, recipients, "dispatcher", revisions, clock, publication);
      if (decision?.outcome === "claimed" && provider.prepareSubmission) {
        const witness = provider.prepareSubmission({ clientRef: decision.clientRef, to: decision.to, body: decision.body });
        if (!witness || !storedWitness({ submission_witness_version: witness.version,
          submission_witness_key_id: witness.keyId, submission_witness_mac: witness.mac })) throw new Error("Submission witness unavailable before claim commit");
        const prepared = await tx.query(`UPDATE delivery_attempt SET submission_witness_version=$5,
          submission_witness_key_id=$6::uuid,submission_witness_mac=$7 WHERE tenant_id=$1::uuid AND attempt_id=$2::uuid
          AND intent_id=$3::uuid AND client_ref=$4::uuid AND state='submitting' AND provider_sid IS NULL
          AND submission_witness_version IS NULL RETURNING attempt_id`,
        [authorized.tenantId, decision.attemptId, decision.intentId, decision.clientRef, witness.version, witness.keyId, witness.mac]);
        if (prepared.length !== 1) throw new Error("Submission witness preparation conflicts with saved attempt");
        decision = { ...decision, witness: { ...witness } };
      }
      // Waiting on policy/contact/intent locks can expire/revoke the lease. Throw to roll back the
      // actual claim/attempt transaction before any external side effect.
      await access?.require(tx,authorized,"messaging.dispatch");
      return decision;
    });
    if (!decision) {
      continue;
    }
    if (decision.outcome !== "claimed") {
      results.push({ intentId, outcome: decision.outcome });
      continue;
    }
    let answer: Awaited<ReturnType<SmsProvider["submit"]>>;
    try {
      answer = await provider.submit({ clientRef: decision.clientRef, to: decision.to, body: decision.body,
        ...(decision.witness ? { witness: decision.witness } : {}) });
    } catch {
      // A transport exception cannot establish that the provider did not accept the text.
      answer = { kind: "lost_response" };
    }
    const outcome = await withTransaction(pool, async (tx) => {
      await setTransactionContext(tx, authorized);
      await access?.require(tx,authorized,"messaging.dispatch");
      return recordProviderSubmitResult(tx, authorized, decision, answer);
    });
    results.push({ intentId, outcome });
  }
  return results;
}

/** A provider status callback: deduplicated, correlated by sid when it can be, never a downgrade. */
export async function recordProviderEvent(
  tx: Tx,
  authorized: AuthorizedContext,
  eventInput: { eventId: string; sid: string; status: "accepted" | "delivered" | "undelivered" | "failed"; providerTime: Date | null },
  _clock?: Clock, // Legacy call compatibility; receipt time is the actual DB clock.
): Promise<{ duplicate: boolean; applied: boolean }> {
  if (!authorized.capabilities.includes(WORKER_CAPABILITY)) throw new Error("Provider event needs messaging worker scope");
  let event: typeof eventInput;
  try { event = { eventId: eventInput.eventId, sid: eventInput.sid, status: eventInput.status,
    providerTime: eventInput.providerTime === null ? null : new Date(eventInput.providerTime.getTime()) }; }
  catch { throw new Error("Provider event facts invalid"); }
  if (typeof event.eventId !== "string" || !event.eventId || event.eventId.length > 512 || /[\r\n]/.test(event.eventId)
    || typeof event.sid !== "string" || !event.sid || event.sid.length > 200 || !EVENT_STATUS[event.status]
    || (event.providerTime !== null && (!(event.providerTime instanceof Date) || !Number.isFinite(event.providerTime.getTime())))) {
    throw new Error("Provider event facts invalid");
  }
  const tenantId = authorized.tenantId;
  await lockProviderSid(tx, tenantId, event.sid);
  const at = await databaseObservationTime(tx);
  const providerTime = event.providerTime === null ? null : event.providerTime.toISOString();
  const inserted = await tx.query(
    `INSERT INTO provider_event (tenant_id, event_id, provider_sid, status, provider_time, received_at)
     VALUES ($1::uuid, $2, $3, $4, $5::timestamptz, $6::timestamptz) ON CONFLICT DO NOTHING RETURNING event_id`,
    [tenantId, event.eventId, event.sid, event.status, providerTime, at],
  );
  if (inserted.length === 0) {
    const existing = await tx.query<{ same_fact: boolean }>(`SELECT (provider_sid=$3 AND status=$4
      AND provider_time IS NOT DISTINCT FROM $5::timestamptz) AS same_fact FROM provider_event
      WHERE tenant_id=$1::uuid AND event_id=$2`, [tenantId, event.eventId, event.sid, event.status, providerTime]);
    if (existing.length !== 1 || existing[0]?.same_fact !== true) throw new Error("Provider event identity conflict");
    return { duplicate: true, applied: false };
  }
  const attempt = await tx.query<{ attempt_id: string; intent_id: string }>(
    "SELECT attempt_id::text, intent_id::text FROM delivery_attempt WHERE tenant_id = $1::uuid AND provider_sid = $2",
    [tenantId, event.sid],
  );
  if (attempt.length > 1) throw new Error("Provider resource association ambiguous");
  const found = attempt[0];
  if (!found) {
    // Callback before the send response: kept, and applied when the response is recorded.
    return { duplicate: false, applied: false };
  }
  return { duplicate: false, applied: await applyStatus(tx, tenantId, found.attempt_id, found.intent_id, EVENT_STATUS[event.status]!, at) };
}

/**
 * Reconciles "delivery uncertain" attempts from provider evidence: a message the provider has is
 * accepted (and persisted callbacks finish it). A lookup returning no evidence leaves delivery
 * uncertain, rather than claiming definite failure. Nothing is resent automatically.
 */
export async function reconcileUncertain(
  pool: Pool,
  authorized: AuthorizedContext,
  clock: Clock,
  provider: SmsProvider,
  access?: MessagingAccess,
  scope?: ReconciliationScope,
): Promise<{ intentId: string; outcome: string }[]> {
  if (!authorized.capabilities.includes(WORKER_CAPABILITY)) {
    throw new Error("reconciliation needs the messaging worker capability");
  }
  if (access && !scope) throw new Error("Source-specific attempt reconciliation scope required");
  const attemptId = scope?.attemptId ?? null, sourceOutboxId = scope?.sourceOutboxId ?? null;
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  if (scope && (!uuid.test(attemptId!) || !uuid.test(sourceOutboxId!))) throw new Error("Reconciliation source filter invalid");
  const pending = await withTransaction(pool, async (tx) => {
    await setTransactionContext(tx, authorized);
    await access?.require(tx,authorized,"messaging.reconcile");
    return tx.query<{ attempt_id: string; intent_id: string; client_ref: string; provider_sid: string | null;
      submission_witness_version: string | null; submission_witness_key_id: string | null; submission_witness_mac: string | null }>(
      `SELECT a.attempt_id::text,a.intent_id::text,a.client_ref::text,a.provider_sid,a.submission_witness_version,
         a.submission_witness_key_id::text,a.submission_witness_mac FROM delivery_attempt a
       JOIN message_intent i ON i.tenant_id=a.tenant_id AND i.intent_id=a.intent_id WHERE a.tenant_id=$1::uuid
       AND ($2::uuid IS NULL OR a.attempt_id=$2::uuid) AND ($3::uuid IS NULL OR i.source_outbox_id=$3::uuid)
       AND (a.state='ambiguous' OR (a.state='provider_accepted' AND a.provider_sid IS NOT NULL)) ORDER BY a.started_at`,
      [authorized.tenantId, attemptId, sourceOutboxId],
    );
  });
  const results: { intentId: string; outcome: string }[] = [];
  for (const row of pending) {
    const witness = storedWitness(row);
    let evidence: ProviderResourceReceipt | null = null;
    try {
      if (row.provider_sid !== null) {
        // Read-only fetch uses exactly the actual saved SID and immutable MAC.
        // Missing key/witness cannot fall back to current phone or a broad scan.
        if (provider.fetchKnown && witness) evidence = await provider.fetchKnown({ sid: row.provider_sid, clientRef: row.client_ref, witness });
      } else {
        const legacy = await provider.lookup(row.client_ref);
        if (legacy) evidence = { ...legacy, providerTime: null };
      }
      if (evidence) {
        if (typeof evidence.sid !== "string" || !evidence.sid || evidence.sid.length > 200
          || !["accepted","delivered","undelivered","failed","unknown"].includes(evidence.status)
          || (evidence.providerTime !== null && (!(evidence.providerTime instanceof Date) || !Number.isFinite(evidence.providerTime.getTime())))
          || (row.provider_sid !== null && evidence.sid !== row.provider_sid)) evidence = null;
        else evidence = { sid: evidence.sid, status: evidence.status,
          providerTime: evidence.providerTime === null ? null : new Date(evidence.providerTime.getTime()) };
      }
    } catch { evidence = null; } // Read failure is not proof of no-send.
    const observed = evidence;
    const outcome = await withTransaction(pool, async (tx) => {
      await setTransactionContext(tx, authorized);
      await access?.require(tx,authorized,"messaging.reconcile");
      if (observed) await lockProviderSid(tx, authorized.tenantId, observed.sid);
      const current = await tx.query<{ client_ref: string; provider_sid: string | null; state: string;
        submission_witness_version: string | null; submission_witness_key_id: string | null; submission_witness_mac: string | null }>(
        `SELECT client_ref::text,provider_sid,state,submission_witness_version,submission_witness_key_id::text,submission_witness_mac
         FROM delivery_attempt WHERE tenant_id=$1::uuid AND attempt_id=$2::uuid AND intent_id=$3::uuid FOR UPDATE`,
        [authorized.tenantId,row.attempt_id,row.intent_id]);
      const actual = current[0];
      if (current.length !== 1 || !actual || actual.client_ref !== row.client_ref) throw new Error("Reconciliation saved attempt unavailable");
      if (!observed || actual.provider_sid !== row.provider_sid || JSON.stringify(storedWitness(actual)) !== JSON.stringify(witness)) {
        return attemptState(tx, authorized.tenantId, row.attempt_id, row.intent_id);
      }
      const at = await databaseObservationTime(tx);
      await associateProviderSid(tx, authorized.tenantId, row.attempt_id, row.intent_id, observed.sid, at);
      if (observed.status === "unknown") {
        if (actual.state !== "delivered" && actual.state !== "definite_failure")
          await openException(tx, authorized.tenantId, "delivery_uncertain", { intentId: row.intent_id }, at);
      } else {
        await recordProviderEvent(tx, authorized, { eventId: `known-submission:${row.attempt_id}:${observed.sid}:${observed.status}:${observed.providerTime?.toISOString() ?? "none"}`,
          sid: observed.sid,status: observed.status,providerTime: observed.providerTime });
      }
      return attemptState(tx, authorized.tenantId, row.attempt_id, row.intent_id);
    });
    results.push({ intentId: row.intent_id, outcome });
  }
  return results;
}

/** A crash after claim may have reached the vendor. Expired submitting attempts become uncertain,
 * never pending. The provider lookup/callback is the only path to resolving that uncertainty.
 */
export async function recoverExpiredSubmitting(tx: Tx, authorized: AuthorizedContext, access: MessagingAccess) {
  await access.require(tx,authorized,"messaging.reconcile");
  const rows = await tx.query<{ attempt_id: string; intent_id: string }>(
    `SELECT a.attempt_id::text,a.intent_id::text FROM delivery_attempt a
     JOIN message_intent i USING(tenant_id,intent_id)
     WHERE a.tenant_id=$1::uuid AND a.state='submitting' AND i.state='submitting'
       AND a.lease_until<=clock_timestamp() ORDER BY a.attempt_id FOR UPDATE OF a,i SKIP LOCKED`,[authorized.tenantId]);
  for (const row of rows) {
    await tx.query(`UPDATE delivery_attempt SET state='ambiguous',updated_at=clock_timestamp()
      WHERE tenant_id=$1::uuid AND attempt_id=$2::uuid AND state='submitting'`,[authorized.tenantId,row.attempt_id]);
    await tx.query(`UPDATE message_intent SET state='ambiguous',updated_at=clock_timestamp()
      WHERE tenant_id=$1::uuid AND intent_id=$2::uuid AND state='submitting'`,[authorized.tenantId,row.intent_id]);
    await tx.query(`INSERT INTO messaging_exception(tenant_id,item_id,kind,intent_id,created_at)
      VALUES($1::uuid,$2::uuid,'delivery_uncertain',$3::uuid,clock_timestamp()) ON CONFLICT DO NOTHING`,
    [authorized.tenantId,randomUUID(),row.intent_id]);
  }
  return rows.map(row=>row.intent_id);
}

/** BL-042 A2: a phoned outcome is logged with actor, channel and result; it never becomes a receipt. */
export async function recordPhonedOutcome(
  tx: Tx,
  authorized: AuthorizedContext,
  input: { intentId: string; channel: "phone" | "in_person"; result: "reached" | "no_answer" | "left_message" | "wrong_number" },
  clock: Clock,
): Promise<{ family: "committed" } | { family: "forbidden" }> {
  if (!authorized.capabilities.includes("chase_seat")) {
    return { family: "forbidden" };
  }
  const intent = await tx.query("SELECT 1 FROM message_intent WHERE tenant_id = $1::uuid AND intent_id = $2::uuid", [authorized.tenantId, input.intentId]);
  if (intent.length === 0) {
    return { family: "forbidden" };
  }
  await tx.query(
    `INSERT INTO phoned_outcome (tenant_id, outcome_id, intent_id, actor_id, channel, result, recorded_at)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7::timestamptz)`,
    [authorized.tenantId, randomUUID(), input.intentId, authorized.actorId, input.channel, input.result, clock.now().toISOString()],
  );
  return { family: "committed" };
}

export interface Tally {
  intended: number;
  delivered: number;
  undelivered: number;
  optedOut: number;
  companionshipRouted: number;
  uncertain: number;
  pending: number;
}

/** BL-042 A3: the result of one change, by the purpose and occurrence it was sent for. */
export async function tallyChange(tx: Tx, authorized: AuthorizedContext, purpose: string, occurrenceId: string): Promise<Tally> {
  const rows = await tx.query<{ state: string; n: string }>(
    `SELECT state, count(*)::text AS n FROM message_intent
     WHERE tenant_id = $1::uuid AND purpose = $2 AND occurrence_id = $3::uuid AND state <> 'superseded'
     GROUP BY state`,
    [authorized.tenantId, purpose, occurrenceId],
  );
  const count = (...states: string[]) => rows.filter((row) => states.includes(row.state)).reduce((sum, row) => sum + Number(row.n), 0);
  return {
    intended: count(...rows.map((row) => row.state)),
    delivered: count("delivered"),
    undelivered: count("definite_failure", "expired_undelivered"),
    optedOut: count("suppressed_opt_out"),
    companionshipRouted: count("companionship_routed"),
    uncertain: count("ambiguous"),
    pending: count("pending", "held_quiet", "submitting", "provider_accepted"),
  };
}

/** Leader exceptions view: words a leader can act on, never "notified" for an uncertain send (BL-042 A1). */
export async function readExceptions(tx: Tx, authorized: AuthorizedContext): Promise<{ kind: string; label: string; personId: string | null; intentId: string | null }[]> {
  const rows = await tx.query<{ kind: string; person_id: string | null; intent_id: string | null }>(
    `SELECT kind, person_id::text, intent_id::text FROM messaging_exception
     WHERE tenant_id = $1::uuid AND resolved_at IS NULL ORDER BY created_at, item_id`,
    [authorized.tenantId],
  );
  const LABEL: Record<string, string> = {
    delivery_uncertain: "Delivery uncertain",
    undelivered: "Undelivered",
    expired_undelivered: "Expired undelivered",
    opted_out: "Opted out of texts",
    stop_all_held: "Held: stop all texts",
    needs_human: "Needs a person",
    wrong_number: "Text contact needs updating",
    replied_without_words: "Replied without words",
  };
  return rows.map((row) => ({ kind: row.kind, label: LABEL[row.kind] ?? row.kind, personId: row.person_id, intentId: row.intent_id }));
}

export type { Locale };
