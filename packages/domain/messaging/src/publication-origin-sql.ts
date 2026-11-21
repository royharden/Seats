/** Provisional construction against the pinned rich publication schema. ROOT owns adoption,
 * worker SELECT/ACL and the canonical authority mutex on every authority mutation path.
 * No transaction is opened here: all reads and authorization use the caller's same Tx.
 */
import type { Tx } from "@seats/db";
import type { AuthorizedContext } from "@seats/shared";
import type { CanonicalPublicationOrigin, PublicationOriginSource } from "./publication-notice.ts";
import type { CurrentMessagingRecipient } from "./current-recipient.ts";
import { requireWorkerLease, type WorkerAuthoritySynchronization, type WorkerLease } from "./worker-lease.ts";
import { publicationDisclosureValid } from "./publication-disclosure.ts";

export interface PublicationRecipientScope {
  origin: CanonicalPublicationOrigin;
  lease: Readonly<WorkerLease>;
  recipientAudience: "driver" | "requester";
  /** Stored per-recipient assignment subjects, never all occupants by default. */
  aboutPersonIds: readonly string[];
}
export interface PublicationOriginSqlDependencies {
  publicBaseUrl?: string;
  lease: WorkerLease;
  synchronize: WorkerAuthoritySynchronization;
  /** Bind D29 requireMessagingPurpose + readCurrentMessagingRecipient in this exact Tx,
   * including current authorization for ALL about-person IDs. Null denies the origin.
   * This required port grants no authority by itself; bootstrap must install the real reader.
   */
  currentRecipient(tx: Tx, authorized: AuthorizedContext, scope: PublicationRecipientScope):
    Promise<(CurrentMessagingRecipient & { eligibleAboutPersonIds: readonly string[] }) | null>;
  /** Server keyed token, shared with canonical text_suppression; never a plain phone hash. */
  contactToken(tenantId: string, phone: string): string;
}
type Row = Record<string, unknown>;
const denied = (): never => { throw new Error("Canonical SQL publication origin unavailable"); };
function text(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) return denied();
  return value;
}
function id(value: unknown): string {
  const result = text(value);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(result)) return denied();
  return result;
}
function revision(value: unknown, minimum = 0): string {
  const result = text(value);
  if (!/^(0|[1-9]\d*)$/.test(result) || !Number.isSafeInteger(Number(result)) || Number(result) < minimum) return denied();
  return result;
}
function object(value: unknown): Row {
  if (!value || typeof value !== "object" || Array.isArray(value)) return denied();
  return value as Row;
}
function params(value: unknown): Readonly<Record<string, string>> {
  const row = object(value);
  if (Object.values(row).some(value => typeof value !== "string")) return denied();
  return Object.freeze({ ...row }) as Readonly<Record<string, string>>;
}
function sameParams(a: Readonly<Record<string, string>>, b: Readonly<Record<string, string>>): boolean {
  const keys = Object.keys(a).sort(), other = Object.keys(b).sort();
  return keys.length === other.length && keys.every((key, index) => key === other[index] && a[key] === b[key]);
}
function ids(value: unknown): string[] {
  if (!Array.isArray(value)) return denied();
  const result = value.map(id);
  if (new Set(result).size !== result.length) return denied();
  return result;
}
function sameIds(a: readonly string[], b: readonly string[]): boolean {
  const left = [...a].sort(), right = [...b].sort();
  return left.length === right.length && left.every((value, index) => value === right[index]);
}
function timestamp(value: unknown): number {
  const parsed = Date.parse(text(value));
  if (!Number.isFinite(parsed)) return denied();
  return parsed;
}

export function createSqlPublicationOriginSource(deps: PublicationOriginSqlDependencies): PublicationOriginSource {
  if (typeof deps.synchronize !== "function" || typeof deps.currentRecipient !== "function"
    || typeof deps.contactToken !== "function" || !deps.lease) return denied();
  const lease = Object.freeze({ ...deps.lease, permittedPersonIds: Object.freeze([...deps.lease.permittedPersonIds]) });
  const { synchronize, currentRecipient, contactToken } = deps;
  return { async lockCurrent(tx, authorized, sourceOutboxId) {
    authorized = Object.freeze({ ...authorized });
    id(sourceOutboxId); id(authorized.tenantId);
    if (lease.tenantId !== authorized.tenantId || lease.jobId !== sourceOutboxId
      || lease.purpose !== "messaging.dispatch" || !lease.occurrenceId) return denied();
    // requireWorkerLease synchronizes the canonical mutex BEFORE any row locks (even outbox).
    await requireWorkerLease(tx, lease, synchronize);
    const rows = await tx.query<Row>(`SELECT b.tenant_id::text,b.outbox_id::text,b.intent,b.payload,
      n.occurrence_id::text,n.plan_id::text,n.logical_key,n.recipient_person_id::text,
      n.contact_revision,n.consent_revision,n.recipient_authority_revision,n.template,n.template_version,
      n.locale,n.purpose,n.params,n.expires_at::text,n.recipient_audience,
      p.plan_revision::text,q.occurrence_revision::text,q.previous_plan_revision::text,
      o.revision::text AS current_occurrence_revision,o.publication_revision::text AS current_plan_revision,o.status AS occurrence_status
      FROM domain_outbox b JOIN dispatch_publication_notice n ON n.tenant_id=b.tenant_id AND n.outbox_id=b.outbox_id
      JOIN dispatch_plan p ON p.tenant_id=n.tenant_id AND p.occurrence_id=n.occurrence_id AND p.plan_id=n.plan_id
      JOIN dispatch_proposal q ON q.tenant_id=p.tenant_id AND q.occurrence_id=p.occurrence_id AND q.proposal_id=p.proposal_id
      JOIN occurrence o ON o.tenant_id=n.tenant_id AND o.occurrence_id=n.occurrence_id
      WHERE b.tenant_id=$1::uuid AND b.outbox_id=$2::uuid FOR SHARE OF b,n,p,q,o`, [authorized.tenantId, sourceOutboxId]);
    if (rows.length !== 1) return denied();
    const row = rows[0]!;
    if (row.tenant_id !== authorized.tenantId || row.outbox_id !== sourceOutboxId || row.intent !== "messaging.dispatch") return denied();
    const payload = object(row.payload);
    const occurrenceId = id(row.occurrence_id), planId = id(row.plan_id), recipientPersonId = id(row.recipient_person_id);
    const occurrenceRevision = revision(row.occurrence_revision, 1), planRevision = revision(row.plan_revision, 1);
    if (occurrenceId !== lease.occurrenceId || row.current_occurrence_revision !== occurrenceRevision
      || row.current_plan_revision !== planRevision || Number(revision(row.previous_plan_revision)) + 1 !== Number(planRevision)) return denied();
    const locale = row.locale, purpose = row.purpose;
    if (locale !== "en" && locale !== "es" && locale !== "pt-BR") return denied();
    if (purpose !== "assignment" && purpose !== "changed_assignment" && purpose !== "cancellation") return denied();
    // A cancelled occurrence cannot authorize an assignment text even if a broken
    // cancellation writer failed to advance the revision. Current cancellation
    // notices still pass their own full recipient/suppression lineage checks.
    if (row.occurrence_status !== "scheduled" && !(purpose === "cancellation" && row.occurrence_status === "cancelled")) return denied();
    const expiresAt = row.expires_at === null ? null : text(row.expires_at);
    if (expiresAt !== null) timestamp(expiresAt);
    if (purpose !== "changed_assignment" && expiresAt !== null) return denied();
    const stored = {
      sourceOutboxId, tenantId: authorized.tenantId, occurrenceId, occurrenceRevision, planId, planRevision, recipientPersonId,
      contactRevision: revision(row.contact_revision), consentRevision: revision(row.consent_revision),
      recipientAuthorityRevision: revision(row.recipient_authority_revision), template: text(row.template),
      templateVersion: revision(row.template_version, 1), locale, purpose, logicalKey: text(row.logical_key), params: params(row.params),
    } as const;
    if (payload.eventType !== "dispatch.publication_notice" || payload.messagingPurpose !== "messaging.dispatch"
      || payload.outboxId !== sourceOutboxId || (payload.recipientKind !== "member" && payload.recipientKind !== "companionship")
      || !sameIds(ids(payload.permittedPersonIds), [recipientPersonId])) return denied();
    const recipientAudience = row.recipient_audience;
    if ((recipientAudience !== "driver" && recipientAudience !== "requester")
      || payload.recipientAudience !== recipientAudience) return denied();
    for (const key of ["tenantId", "occurrenceId", "occurrenceRevision", "planId", "planRevision", "recipientPersonId",
      "contactRevision", "consentRevision", "recipientAuthorityRevision", "template", "templateVersion", "locale", "purpose", "logicalKey"] as const) {
      if (payload[key] !== stored[key]) return denied();
    }
    if (!sameParams(params(payload.params), stored.params) || (expiresAt === null ? payload.expiresAt !== null
      : timestamp(payload.expiresAt) !== timestamp(expiresAt))) return denied();

    const links = await tx.query<Row>(`SELECT tenant_id::text,source_outbox_id::text,assignment_id::text,route_id::text,
      plan_id::text,plan_revision::text FROM dispatch_notice_assignment
      WHERE tenant_id=$1::uuid AND source_outbox_id=$2::uuid ORDER BY assignment_id FOR SHARE`, [authorized.tenantId, sourceOutboxId]);
    const assignmentIds = ids(links.map(link => link.assignment_id));
    if (assignmentIds.length === 0) return denied();
    const payloadAssignments = payload.assignmentIds === undefined ? [] : ids(payload.assignmentIds);
    if (payload.assignmentId !== undefined) payloadAssignments.push(id(payload.assignmentId));
    if (!sameIds([...new Set(payloadAssignments)], assignmentIds)) return denied();
    const aboutPeople = new Set<string>();
    const driverPeople = new Set<string>();
    for (const link of links) {
      if (link.tenant_id !== authorized.tenantId || link.source_outbox_id !== sourceOutboxId) return denied();
      const routeId = id(link.route_id), linkedPlanId = id(link.plan_id), linkedRevision = revision(link.plan_revision, 1);
      if (Number(linkedRevision) > Number(planRevision) || (linkedRevision === planRevision && linkedPlanId !== planId)) return denied();
      const assignments = await tx.query<Row>(`SELECT a.assignment_id::text,a.active,r.driver_person_id::text
        FROM dispatch_assignment_leg a JOIN dispatch_route r ON r.tenant_id=a.tenant_id AND r.route_id=a.route_id
          AND r.occurrence_id=a.occurrence_id AND r.direction=a.direction
        JOIN dispatch_plan p ON p.tenant_id=r.tenant_id AND p.occurrence_id=r.occurrence_id AND p.plan_id=r.plan_id
        WHERE a.tenant_id=$1::uuid AND a.assignment_id=$2::uuid AND a.occurrence_id=$3::uuid
          AND a.route_id=$4::uuid AND r.plan_id=$5::uuid AND p.plan_revision=$6::integer FOR SHARE OF a,r,p`,
      [authorized.tenantId, link.assignment_id, occurrenceId, routeId, linkedPlanId, Number(linkedRevision)]);
      if (assignments.length !== 1 || assignments[0]!.assignment_id !== link.assignment_id
        || typeof assignments[0]!.active !== "boolean" || (purpose === "assignment"
          && (!assignments[0]!.active || linkedPlanId !== planId || linkedRevision !== planRevision))) return denied();
      if (recipientAudience === "driver" && id(assignments[0]!.driver_person_id) !== recipientPersonId) return denied();
      driverPeople.add(id(assignments[0]!.driver_person_id));
      const people = await tx.query<Row>(`SELECT person_id::text,active FROM dispatch_assignment_person
        WHERE tenant_id=$1::uuid AND assignment_id=$2::uuid AND occurrence_id=$3::uuid ORDER BY person_id FOR SHARE`,
      [authorized.tenantId, link.assignment_id, occurrenceId]);
      if (people.length === 0) return denied();
      for (const person of people) {
        // Current assignment reads require both leg and person activity. Keep
        // historical people for change/cancellation lineage; their current
        // recipient authority is still checked below in this same transaction.
        if (purpose === "assignment" && person.active !== true) return denied();
        aboutPeople.add(id(person.person_id));
      }
    }
    const subjects = await tx.query<Row>(`SELECT person_id::text FROM dispatch_notice_subject
      WHERE tenant_id=$1::uuid AND source_outbox_id=$2::uuid ORDER BY person_id FOR SHARE`,
    [authorized.tenantId, sourceOutboxId]);
    const subjectIds = ids(subjects.map(subject => subject.person_id));
    if (subjectIds.length === 0 || !sameIds(ids(payload.aboutPersonIds), subjectIds)
      || !sameIds(ids(payload.displayedSubjectIds), subjectIds)
      || subjectIds.some(subject => !aboutPeople.has(subject))
      || (recipientAudience === "driver" && !sameIds([...aboutPeople], subjectIds))) return denied();
    const displayIds = [...new Set([...subjectIds, ...driverPeople])].sort();
    const profiles = await tx.query<Row>(`SELECT person_id::text,given_name FROM people_profile
      WHERE tenant_id=$1::uuid AND person_id=ANY($2::uuid[]) ORDER BY person_id FOR SHARE`,
    [authorized.tenantId, displayIds]);
    if (profiles.length !== displayIds.length || !sameIds(ids(profiles.map(p => p.person_id)), displayIds)) return denied();
    const names = new Map(profiles.map(p => [id(p.person_id), text(p.given_name)]));
    const disclosure = Object.freeze({ recipientAudience, aboutPersonIds: Object.freeze([...subjectIds]),
      subjectFirstNames: Object.freeze(subjectIds.map(person => names.get(person)!)),
      driverFirstNames: Object.freeze([...driverPeople].sort().map(person => names.get(person)!)) });
    // Preserve producer's canonical timestamp spelling so the enqueue DTO comparison stays exact;
    // equality to the stored timestamptz was checked by instant, not driver text formatting.
    const origin: CanonicalPublicationOrigin = Object.freeze({ ...stored,
      expiresAt: expiresAt === null ? null : text(payload.expiresAt), assignmentIds: Object.freeze(assignmentIds), disclosure });
    if (!publicationDisclosureValid(origin, deps.publicBaseUrl)) return denied();
    await requireWorkerLease(tx, lease, synchronize, recipientPersonId);
    const scope = Object.freeze({ origin, lease, recipientAudience, aboutPersonIds: Object.freeze(subjectIds) });
    const current = await currentRecipient(tx, authorized, scope);
    if (!current || current.personId !== recipientPersonId || !/^\+[1-9]\d{6,14}$/.test(current.phone)
      || current.locale !== locale || current.contactRevision !== stored.contactRevision
      || current.consentRevision !== stored.consentRevision || current.recipientAuthorityRevision !== stored.recipientAuthorityRevision
      || !sameIds(ids(current.eligibleAboutPersonIds), scope.aboutPersonIds)) return denied();
    const token = text(contactToken(authorized.tenantId, current.phone));
    const controls = await tx.query<Row>(`SELECT w.stop_all,
      EXISTS (SELECT 1 FROM text_suppression s WHERE s.tenant_id=w.tenant_id AND s.contact_hash=$2 AND s.lifted_at IS NULL) AS suppressed
      FROM ward_messaging_policy w WHERE w.tenant_id=$1::uuid FOR SHARE OF w`, [authorized.tenantId, token]);
    if (controls.length !== 1 || controls[0]!.stop_all !== false || controls[0]!.suppressed !== false) return denied();
    // Lock waits may outlive a lease. Recheck purpose and read wall clock in a separate
    // statement AFTER locks: SELECT target expressions may be evaluated before a row wait.
    await requireWorkerLease(tx, lease, synchronize, recipientPersonId);
    const times = await tx.query<Row>("SELECT clock_timestamp()::text AS at");
    if (times.length !== 1) return denied();
    const now = timestamp(times[0]!.at);
    if (now >= timestamp(lease.leaseUntil) || (expiresAt !== null && now >= timestamp(expiresAt))) return denied();
    return Object.freeze({ ...origin, currentRecipient: Object.freeze({personId:current.personId,phone:current.phone,
      locale:current.locale,contactRevision:current.contactRevision,consentRevision:current.consentRevision,
      recipientAuthorityRevision:current.recipientAuthorityRevision}) });
  } };
}
