/** Private same-Tx origin DATA decoding. This is neither a current route/recipient
 * decision nor suppression, enqueue or send authority. Never serialize its result
 * to jobs, logs or receipts. The real root retains this exact RPC/Tx and must bind
 * the genuine current readers and final durable transition separately. */
import { canonicalDigest } from "../../../../packages/shared/src/digest.ts";
import type { CanonicalPublicationOrigin } from "../../../../packages/domain/messaging/src/publication-notice.ts";
import { publicationDisclosureValid } from "../../../../packages/domain/messaging/src/publication-disclosure.ts";
import { assignmentTemplate, publicationTemplateVersion, renderPublicationMessage } from "../../../../packages/domain/messaging/src/publication-render.ts";
import type { createPublicationWorkerRpc, PublicationWorkerRpcLease } from "./publication-worker-rpc.ts";
import type { ExpectedPublicationRecipient } from "./publication-worker-recipient.ts";

export interface PublicationWorkerOriginData {
  readonly origin: Readonly<CanonicalPublicationOrigin>;
  readonly expectedRecipient: Readonly<ExpectedPublicationRecipient>;
  readonly changeClass: "changed_pickup" | "other_plan_change" | null;
  readonly databaseNow: string;
  readonly validUntil: string;
}
export class PublicationWorkerOriginUnavailable extends Error {
  constructor() { super("Current publication origin DATA unavailable."); }
}
type Row = Record<string, unknown>;
type Rpc = ReturnType<typeof createPublicationWorkerRpc>;
const fail = (): never => { throw new PublicationWorkerOriginUnavailable(); };
function object(v: unknown): Row {
  if (!v || typeof v !== "object" || Array.isArray(v)
    || (Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null)
    || Object.values(Object.getOwnPropertyDescriptors(v)).some(d => !Object.hasOwn(d, "value"))) return fail();
  return v as Row;
}
function exact(v: unknown, keys: readonly string[]): Row {
  const r = object(v);
  if (Reflect.ownKeys(r).length !== keys.length || keys.some(k => !Object.hasOwn(r, k))) return fail();
  return r;
}
function text(v: unknown): string {
  return typeof v === "string" && v.trim().length > 0 ? v : fail();
}
function id(v: unknown): string {
  return typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v) ? v : fail();
}
function list(v: unknown): unknown[] {
  if (!Array.isArray(v) || v.length === 0 || Object.keys(v).length !== v.length
    || Array.from({ length: v.length }, (_, i) => i).some(i => !Object.hasOwn(v, i))) return fail();
  return v;
}
function ids(v: unknown): readonly string[] {
  const result = list(v).map(id);
  if (new Set(result).size !== result.length) return fail();
  return Object.freeze(result.sort());
}
function same(a: readonly string[], b: readonly string[]): boolean {
  const left = [...a].sort(), right = [...b].sort();
  return left.length === right.length && left.every((v, i) => v === right[i]);
}
function revision(v: unknown, minimum = 0n): string {
  // The canonical enqueue contract currently converts these revisions to Number.
  if (typeof v !== "string" || !/^(0|[1-9][0-9]{0,15})$/.test(v)
    || BigInt(v) < minimum || BigInt(v) > BigInt(Number.MAX_SAFE_INTEGER)) return fail();
  return v;
}
function micros(v: unknown): bigint {
  const s = text(v), m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}(?::?\d{2})?)$/.exec(s);
  if (!m || +m[2]! > 23 || +m[3]! > 59 || +m[4]! > 59) return fail();
  const day = Date.parse(m[1]! + "T00:00:00Z");
  if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== m[1]) return fail();
  const z = m[6]!, zone = z === "Z" ? z : z.length === 3 ? z + ":00" : z.includes(":") ? z : z.slice(0, 3) + ":" + z.slice(3);
  const at = Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}${zone}`);
  if (!Number.isFinite(at)) return fail();
  return BigInt(at) * 1000n + BigInt((m[5] ?? "").padEnd(6, "0"));
}
const noticeKeys = ["tenantId", "sourceOutboxId", "occurrenceId", "occurrenceRevision", "planId", "planRevision",
  "recipientPersonId", "recipientAudience", "contactRevision", "consentRevision", "recipientAuthorityRevision",
  "template", "templateVersion", "locale", "purpose", "params", "logicalKey", "expiresAt", "changeClass"] as const;
function notice(v: unknown) {
  const n = exact(v, noticeKeys), p = object(n.params);
  if (Reflect.ownKeys(p).length !== Object.keys(p).length
    || Object.values(p).some(v => typeof v !== "string" || v.length > 1000 || /[\n\r]/.test(v))) return fail();
  if (!["driver", "requester"].includes(text(n.recipientAudience))
    || !["en", "es", "pt-BR"].includes(text(n.locale))
    || !["assignment", "changed_assignment", "cancellation"].includes(text(n.purpose))) return fail();
  const changeClass = n.changeClass;
  if (n.purpose === "changed_assignment" ? !["changed_pickup", "other_plan_change"].includes(text(changeClass)) : changeClass !== null) return fail();
  if (n.purpose === "changed_assignment" ? n.expiresAt === null : n.expiresAt !== null) return fail();
  if (n.expiresAt !== null) micros(n.expiresAt);
  return Object.freeze({ tenantId: id(n.tenantId), sourceOutboxId: id(n.sourceOutboxId), occurrenceId: id(n.occurrenceId),
    occurrenceRevision: revision(n.occurrenceRevision, 1n), planId: id(n.planId), planRevision: revision(n.planRevision, 1n),
    recipientPersonId: id(n.recipientPersonId), recipientAudience: n.recipientAudience as "driver" | "requester",
    contactRevision: revision(n.contactRevision, 1n), consentRevision: revision(n.consentRevision, 1n),
    recipientAuthorityRevision: revision(n.recipientAuthorityRevision, 1n), template: text(n.template),
    templateVersion: revision(n.templateVersion, 1n), locale: n.locale as "en" | "es" | "pt-BR",
    purpose: n.purpose as "assignment" | "changed_assignment" | "cancellation", logicalKey: text(n.logicalKey),
    params: Object.freeze({ ...p }) as Readonly<Record<string, string>>, expiresAt: n.expiresAt as string | null,
    changeClass: changeClass as PublicationWorkerOriginData["changeClass"] });
}
export interface SelectedPublicationWorkerOrigin extends PublicationWorkerOriginData {
  readonly selectedRouteIds: readonly string[];
}
function decode(value: unknown, lease: PublicationWorkerRpcLease, publicBaseUrl?: string): SelectedPublicationWorkerOrigin {
  const f = exact(value, ["notice", "outboxNotice", "eventType", "messagingPurpose", "permittedPersonIds", "recipientKind",
    "currentOccurrenceRevision", "currentPlanRevision", "previousPlanRevision", "occurrenceStatus", "assignments", "aboutPersonIds",
    "displayedSubjectIds", "outboxAssignmentIds", "outboxAboutPersonIds", "outboxDisplayedSubjectIds", "profiles", "validUntil", "databaseNow"]);
  const n = notice(f.notice), outbox = notice(f.outboxNotice);
  const currentOccurrence = revision(f.currentOccurrenceRevision, 1n);
  const currentPlan = revision(f.currentPlanRevision, 1n);
  if (canonicalDigest(n) !== canonicalDigest(outbox) || f.eventType !== "dispatch.publication_notice"
    || f.messagingPurpose !== "messaging.dispatch" || f.recipientKind !== "member"
    || n.tenantId !== lease.tenantId || n.sourceOutboxId !== lease.sourceOutboxId || n.occurrenceId !== lease.occurrenceId
    || n.recipientPersonId !== lease.recipientPersonId || n.recipientAudience !== lease.recipientAudience || n.changeClass !== lease.changeClass
    || !same(ids(f.permittedPersonIds), lease.permittedPersonIds) || !same(lease.permittedPersonIds, [n.recipientPersonId])
    // SQL14/17 deliberately retain the historical causing-notice envelope for
    // changes/cancellations. Decoding it is DATA, never current send permission.
    || BigInt(n.occurrenceRevision) > BigInt(currentOccurrence) || BigInt(n.planRevision) > BigInt(currentPlan)
    || (n.purpose === "assignment" && (currentOccurrence !== n.occurrenceRevision || currentPlan !== n.planRevision
      || f.occurrenceStatus !== "scheduled"))
    || BigInt(revision(f.previousPlanRevision)) + 1n !== BigInt(n.planRevision)
    || (f.occurrenceStatus !== "scheduled" && f.occurrenceStatus !== "cancelled")) return fail();
  const subjects = ids(f.aboutPersonIds);
  if (![f.displayedSubjectIds, f.outboxAboutPersonIds, f.outboxDisplayedSubjectIds].every(v => same(ids(v), subjects))
    || !same(subjects, lease.aboutPersonIds)) return fail();
  const assignmentIds: string[] = [], people = new Set<string>(), drivers = new Set<string>(), routes = new Map<string, string>();
  for (const value of list(f.assignments)) {
    const a = exact(value, ["assignmentId", "routeId", "requestId", "direction", "linkedPlanId", "linkedPlanRevision", "driverId", "active", "people"]);
    const assignmentId = id(a.assignmentId), routeId = id(a.routeId), driverId = id(a.driverId), linkedPlanId = id(a.linkedPlanId);
    const linkedRevision = revision(a.linkedPlanRevision, 1n); id(a.requestId);
    if (assignmentIds.includes(assignmentId) || typeof a.active !== "boolean" || !["outbound", "return"].includes(text(a.direction))
      || BigInt(linkedRevision) > BigInt(n.planRevision) || (linkedRevision === n.planRevision && linkedPlanId !== n.planId)
      || (n.purpose === "assignment" && (!a.active || linkedPlanId !== n.planId || linkedRevision !== n.planRevision))
      || (n.purpose !== "cancellation" && a.direction !== n.params.leg)
      || (n.recipientAudience === "driver" && driverId !== n.recipientPersonId)
      || (routes.has(routeId) && routes.get(routeId) !== driverId)) return fail();
    routes.set(routeId, driverId); drivers.add(driverId); assignmentIds.push(assignmentId);
    const perAssignment = new Set<string>();
    for (const value of list(a.people)) {
      const p = exact(value, ["personId", "active"]), personId = id(p.personId);
      if (perAssignment.has(personId) || typeof p.active !== "boolean" || (n.purpose === "assignment" && !p.active)) return fail();
      perAssignment.add(personId); people.add(personId);
    }
  }
  if (!same(ids(f.outboxAssignmentIds), assignmentIds) || subjects.some(p => !people.has(p))
    || (n.recipientAudience === "driver" && !same(subjects, [...people]))) return fail();
  const displayIds = [...new Set([...subjects, ...drivers])].sort(), names = new Map<string, string>();
  for (const value of list(f.profiles)) {
    const p = exact(value, ["personId", "givenName"]), personId = id(p.personId);
    if (names.has(personId)) return fail();
    names.set(personId, text(p.givenName));
  }
  if (!same([...names.keys()], displayIds)) return fail();
  const { recipientAudience, changeClass, ...stored } = n;
  const origin: Readonly<CanonicalPublicationOrigin> = Object.freeze({ ...stored, assignmentIds: Object.freeze(assignmentIds.sort()),
    disclosure: Object.freeze({ recipientAudience, aboutPersonIds: subjects,
      subjectFirstNames: Object.freeze(subjects.map(p => names.get(p)!)), driverFirstNames: Object.freeze([...drivers].sort().map(p => names.get(p)!)) }) });
  if ((n.purpose !== "cancellation" && !assignmentTemplate(n.template)) || !publicationDisclosureValid(origin, publicBaseUrl)) return fail();
  // Named publication cancellation is v2; generic dated-meeting v1 is a distinct
  // catalogue contract. Honor the stored version, never relabel/replay old rows.
  const version = publicationTemplateVersion(n.template);
  if (version === null || String(version) !== n.templateVersion
    || !renderPublicationMessage(n.template, n.locale, { ...n.params }, publicBaseUrl, Number(n.templateVersion))) return fail();
  const at = micros(f.databaseNow), until = micros(f.validUntil);
  if (until !== micros(lease.validUntil) || at < micros(lease.databaseNow) || at >= until
    || (n.expiresAt !== null && at >= micros(n.expiresAt))) return fail();
  return Object.freeze({ origin, selectedRouteIds: Object.freeze([...routes.keys()].sort()),
    changeClass, databaseNow: text(f.databaseNow), validUntil: text(f.validUntil),
    expectedRecipient: Object.freeze({ tenantId: n.tenantId, sourceOutboxId: n.sourceOutboxId, occurrenceId: n.occurrenceId,
      recipientPersonId: n.recipientPersonId, recipientAudience, aboutPersonIds: subjects, contactRevision: n.contactRevision,
      consentRevision: n.consentRevision, recipientAuthorityRevision: n.recipientAuthorityRevision, locale: n.locale }) });
}

/** Pass the actual installed RPC003 instance belonging to the held private Tx.
 * Its WeakMap authenticates handles; no generic DATA/token/query callback exists.
 * Errors, including original SQL/transaction uncertainty, escape without retry. */
export function createSelectedPublicationWorkerOrigin(rpc: Rpc, options: { readonly publicBaseUrl?: string } = {}) {
  const readOrigin = rpc.readOrigin.bind(rpc), requireLease = rpc.require.bind(rpc), publicBaseUrl = options.publicBaseUrl;
  return async (lease: PublicationWorkerRpcLease): Promise<SelectedPublicationWorkerOrigin | null> => {
    const frame = await readOrigin(lease);
    if (frame === null) return null;
    const data = decode(frame, lease, publicBaseUrl);
    const finalLease = await requireLease(lease);
    if (!finalLease) return null;
    if (micros(finalLease.databaseNow) < micros(data.databaseNow)
      || (data.origin.expiresAt !== null && micros(finalLease.databaseNow) >= micros(data.origin.expiresAt))) return fail();
    return data;
  };
}

export function createPublicationWorkerOrigin(rpc: Rpc, options: { readonly publicBaseUrl?: string } = {}) {
  const read = createSelectedPublicationWorkerOrigin(rpc, options);
  return async (lease: PublicationWorkerRpcLease): Promise<PublicationWorkerOriginData | null> => {
    const data = await read(lease);
    if (!data) return null;
    const {selectedRouteIds: _routes, ...origin} = data;
    return Object.freeze(origin);
  };
}
