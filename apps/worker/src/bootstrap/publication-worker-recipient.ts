/** Same-Tx selected-recipient composition. The fixed RPC owns the opaque lease;
 * the canonical notice planner alone owns age/channel/consent decisions.
 * This ephemeral result is not source, suppression, enqueue or send authority. */
import { planNoticesFromFacts, type NoticePlanningFacts } from "../../../../packages/domain/consent/src/text-consent.ts";
import { canonicalDigest } from "../../../../packages/shared/src/digest.ts";
import { localDate } from "../../../../packages/domain/people/src/dates.ts";
import type { createPublicationWorkerRpc, PublicationWorkerRpcLease, PublicationWorkerRecipientFacts } from "./publication-worker-rpc.ts";

export interface ExpectedPublicationRecipient {
  readonly tenantId: string;
  readonly sourceOutboxId: string;
  readonly occurrenceId: string;
  readonly recipientPersonId: string;
  readonly recipientAudience: "driver" | "requester";
  readonly aboutPersonIds: readonly string[];
  readonly contactRevision: string;
  readonly consentRevision: string;
  readonly recipientAuthorityRevision: string;
  readonly locale: "en" | "es" | "pt-BR";
}

export interface PublicationWorkerCurrentRecipient {
  readonly personId: string;
  readonly phone: string;
  readonly locale: "en" | "es" | "pt-BR";
  readonly contactRevision: string;
  readonly consentRevision: string;
  readonly recipientAuthorityRevision: string;
  readonly eligibleAboutPersonIds: readonly string[];
  readonly workerRevision: string;
  readonly observedAt: string;
  readonly validUntil: string;
}

type Row = Record<string, unknown>;
type Rpc = ReturnType<typeof createPublicationWorkerRpc>;
const object = (v: unknown): v is Row => !!v && typeof v === "object" && !Array.isArray(v);
const exact = (v: unknown, names: readonly string[]): v is Row => object(v)
  && Object.keys(v).length === names.length && names.every(k => Object.hasOwn(v, k));
const uuid = (v: unknown): v is string => typeof v === "string"
  && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const ids = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.every(uuid) && new Set(v).size === v.length;
const sameIds = (a: readonly string[], b: readonly string[]) => a.length === b.length
  && new Set(a).size === a.length && [...a].sort().every((id, i) => id === [...b].sort()[i]);
const revision = (v: unknown): v is string => typeof v === "string" && /^[1-9][0-9]{0,18}$/.test(v)
  && BigInt(v) <= 9223372036854775807n;
const instant = (v: unknown): number => typeof v === "string" && v.trim() ? Date.parse(v) : NaN;

function localDay(at: string, zone: string): string | null {
  if (!Number.isFinite(instant(at)) || typeof zone !== "string" || !zone.trim()) return null;
  try {
    return localDate(new Date(at), zone);
  } catch { return null; }
}

/** Structural privacy projection, faithfully adapted from the accepted selectedFacts
 * boundary. Do not decide eligibility here or demand membership on subject profiles. */
function selectedFacts(raw: unknown, lease: PublicationWorkerRpcLease, on: string): NoticePlanningFacts | null {
  const subjects = lease.recipientAudience === "driver" ? [lease.recipientPersonId] : [...lease.aboutPersonIds];
  const profiles = [...new Set([...subjects, lease.recipientPersonId])];
  if (!exact(raw, ["on", "riderIds", "scope", "profiles", "subjects", "texts"]) || raw.on !== on
    || !ids(raw.riderIds) || !sameIds(raw.riderIds, subjects)
    || !exact(raw.scope, ["kind", "personId"]) || raw.scope.kind !== "selected-recipient" || raw.scope.personId !== lease.recipientPersonId
    || !Array.isArray(raw.profiles) || !Array.isArray(raw.subjects) || !Array.isArray(raw.texts)) return null;
  const profileIds = raw.profiles.map(p => object(p) ? p.personId : null);
  const subjectIds = raw.subjects.map(p => object(p) ? p.personId : null);
  const textIds = raw.texts.map(p => object(p) ? p.personId : null);
  if (!ids(profileIds) || !sameIds(profileIds, profiles) || !ids(subjectIds) || !sameIds(subjectIds, subjects)
    || !ids(textIds) || !sameIds(textIds, [lease.recipientPersonId])) return null;
  for (const p of raw.profiles) if (!exact(p, ["personId", "givenName", "birthDate", "accountState", "messageLanguage", "householdNotices"])
    || typeof p.givenName !== "string" || (p.birthDate !== null && typeof p.birthDate !== "string")
    || typeof p.accountState !== "string" || (p.messageLanguage !== null && typeof p.messageLanguage !== "string")
    || typeof p.householdNotices !== "boolean") return null;
  for (const s of raw.subjects) {
    if (!exact(s, ["personId", "guardians", "householdMembers"]) || !Array.isArray(s.guardians) || !Array.isArray(s.householdMembers)
      || s.guardians.length > 1 || s.householdMembers.length > 1) return null;
    for (const g of s.guardians) if (!exact(g, ["adultId", "noticesOn"]) || g.adultId !== lease.recipientPersonId
      || typeof g.noticesOn !== "boolean") return null;
    for (const h of s.householdMembers) if (!exact(h, ["personId", "guardianHistory"]) || h.personId !== lease.recipientPersonId
      || (h.guardianHistory !== null && (!exact(h.guardianHistory, ["accepted", "pastAcceptance"])
        || typeof h.guardianHistory.accepted !== "boolean" || typeof h.guardianHistory.pastAcceptance !== "boolean"))) return null;
  }
  for (const t of raw.texts) if (!exact(t, ["personId", "phone", "consent"])
    || (t.phone !== null && (typeof t.phone !== "string" || !/^\+[1-9][0-9]{6,14}$/.test(t.phone)))
    || !["given", "stopped", "disputed", "absent"].includes(String(t.consent))) return null;
  // All object/array shapes are checked above. The canonical planner performs the
  // remaining date/enumeration validation and the only consent/precedence algorithm.
  return structuredClone(raw) as unknown as NoticePlanningFacts;
}

function sameLease(a: PublicationWorkerRpcLease, b: PublicationWorkerRpcLease): boolean {
  const {databaseNow: _a, ...left} = a, {databaseNow: _b, ...right} = b;
  return canonicalDigest(left) === canonicalDigest(right) && Number.isFinite(instant(b.databaseNow))
    && instant(b.databaseNow) >= instant(a.databaseNow) && instant(b.databaseNow) < instant(b.validUntil);
}

function plan(frame: PublicationWorkerRecipientFacts) {
  if (![frame.contactRevision, frame.consentRevision, frame.recipientAuthorityRevision].every(revision)
    || localDay(frame.lease.databaseNow, frame.timezone) !== frame.localToday) return null;
  const facts = selectedFacts(frame.facts, frame.lease, frame.localToday);
  if (!facts) return null;
  const result = planNoticesFromFacts(facts);
  const subjects = frame.lease.recipientAudience === "driver" ? [frame.lease.recipientPersonId] : frame.lease.aboutPersonIds;
  if (!result || result.length !== subjects.length || !sameIds(result.map(p => p.about), subjects)
    || result.some(p => p.personId !== frame.lease.recipientPersonId || p.status !== "receiving"
      || typeof p.phone !== "string" || !/^\+[1-9][0-9]{6,14}$/.test(p.phone)
      || !["en", "es", "pt-BR"].includes(String(p.language)))) return null;
  const first = result[0]!;
  if (result.some(p => p.phone !== first.phone || p.language !== first.language)) return null;
  return {phone: first.phone!, locale: first.language!, facts};
}

function frameIdentity(frame: PublicationWorkerRecipientFacts): string {
  const {databaseNow: _clock, ...lease} = frame.lease;
  // Ephemeral equality only: this value/facts/phone must never be logged or persisted.
  return canonicalDigest({...frame, lease});
}

/** The expected tuple comes from a separately validated stored origin, never a
 * queued member DTO. It only restricts the real RPC scope. SQL errors and uncertain
 * outer commits escape; no new transaction, cached grant or retry is introduced. */
export function createPublicationWorkerRecipient(rpc: Rpc) {
  const requireLease = rpc.require.bind(rpc), readFacts = rpc.readRecipientFacts.bind(rpc);
  return async (issued: PublicationWorkerRpcLease, expected: ExpectedPublicationRecipient): Promise<PublicationWorkerCurrentRecipient | null> => {
    if (!expected || typeof expected !== "object") return null;
    const selected = Object.freeze({tenantId: expected.tenantId, sourceOutboxId: expected.sourceOutboxId,
      occurrenceId: expected.occurrenceId, recipientPersonId: expected.recipientPersonId,
      recipientAudience: expected.recipientAudience, aboutPersonIds: Object.freeze(Array.isArray(expected.aboutPersonIds) ? [...expected.aboutPersonIds] : []),
      contactRevision: expected.contactRevision, consentRevision: expected.consentRevision,
      recipientAuthorityRevision: expected.recipientAuthorityRevision, locale: expected.locale});
    if (![selected.tenantId, selected.sourceOutboxId, selected.occurrenceId, selected.recipientPersonId].every(uuid)
      || !ids(selected.aboutPersonIds) || !["driver", "requester"].includes(selected.recipientAudience)
      || ![selected.contactRevision, selected.consentRevision, selected.recipientAuthorityRevision].every(revision)
      || !["en", "es", "pt-BR"].includes(selected.locale)) return null;
    // Require authentic handle identity before any DATA call; copying a lease object
    // does not copy the private token in D66's exact factory/Tx WeakMap.
    const lease = await requireLease(issued);
    if (!lease || lease.tenantId !== selected.tenantId || lease.sourceOutboxId !== selected.sourceOutboxId
      || lease.occurrenceId !== selected.occurrenceId || lease.recipientPersonId !== selected.recipientPersonId
      || lease.recipientAudience !== selected.recipientAudience || !sameIds(lease.aboutPersonIds, selected.aboutPersonIds)) return null;
    const read = async (handle: PublicationWorkerRpcLease) => {
      const frame = await readFacts(handle);
      if (!frame || !sameLease(handle, frame.lease) || frame.contactRevision !== selected.contactRevision
        || frame.consentRevision !== selected.consentRevision || frame.recipientAuthorityRevision !== selected.recipientAuthorityRevision) return null;
      const current = plan(frame);
      return current && current.locale === selected.locale ? {frame, current} : null;
    };
    const before = await read(lease);
    if (!before) return null;
    const after = await read(before.frame.lease);
    if (!after || frameIdentity(before.frame) !== frameIdentity(after.frame)
      || canonicalDigest(before.current) !== canonicalDigest(after.current)) return null;
    const final = await requireLease(after.frame.lease);
    if (!final || !sameLease(after.frame.lease, final) || localDay(final.databaseNow, after.frame.timezone) !== after.frame.localToday) return null;
    return Object.freeze({personId: final.recipientPersonId, phone: after.current.phone, locale: after.current.locale,
      contactRevision: after.frame.contactRevision, consentRevision: after.frame.consentRevision,
      recipientAuthorityRevision: after.frame.recipientAuthorityRevision, eligibleAboutPersonIds: Object.freeze([...final.aboutPersonIds]),
      workerRevision: final.revision, observedAt: final.databaseNow, validUntil: final.validUntil});
  };
}
