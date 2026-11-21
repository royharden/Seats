/** Canonical DATA witness encoding shared by the publication writer, current
 * app reader and bounded worker RPC adapter. A digest is a derived fingerprint,
 * never a database revision or permission. Callers must actually read the full
 * scoped current rows under their canonical original purpose/locks, validate
 * assignment/timing/source/expiry and compare the persisted grant themselves.
 * No SMS-consent or notice preference is a driver contact authorization fact. */
import { canonicalDigest } from "../../../shared/src/digest.ts";
import { databaseTimestampMicros } from "../../../shared/src/database-clock.ts";
import { ageOn, assertIsoDate } from "../../people/src/dates.ts";

export interface ContactProfileFact {
  personId: string; givenName: string; birthDate: string | null;
  accountState: "record" | "claimed"; revision: string;
}
export interface ContactMembershipFact { personId: string; revision: string; capabilities: readonly string[] }
export interface ContactPointFact {
  contactId: string; personId: string; revision: string; value: string;
  state: "verified" | "unverified"; signIn: boolean; createdAt: string;
}
/** Rows without counters are represented by their actual scalar facts. Their
 * canonical fingerprints are labelled as such; no revision=1 is invented. */
export interface ContactGuardianFact {
  linkId: string; adultId: string; minorId: string; state: string;
  acceptedAt: string | null; endedAt: string | null;
}
export interface ContactHouseholdFact {
  personId: string; householdId: string; joinedOn: string; leftOn: string | null; householdRevision: string;
}
export interface AcceptedLeaderContactFact {
  subjectPersonId: string; contactOwnerPersonId: string; contactId: string;
  configurationIdentity: string; policyDigest: string;
}
export interface ContactScopeRevisionFacts {
  tenantId: string; occurrenceId: string; occurrenceRevision: string;
  planId: string; planRevision: string; assignmentId: string; driverPersonId: string;
  onDate: string; routeKind: "direct" | "guardian" | "leader";
  subject: ContactProfileFact; owner: ContactProfileFact; contact: ContactPointFact;
  driverMembership: ContactMembershipFact;
  ownerMembership: ContactMembershipFact | null;
  /** Complete current links for THIS subject, including disputed/proposed ones,
   * so an ambiguity cannot be hidden by filtering to the chosen adult. */
  guardians: readonly ContactGuardianFact[];
  households: readonly ContactHouseholdFact[];
  acceptedLeader: AcceptedLeaderContactFact | null;
  configurationIdentity: string;
}
export interface ContactScopeRevisions {
  contactRevision: string;
  authorityRevision: string;
  sourceRef: "canonical:assignment-contact-scope.v1";
  sourceRevision: string;
}
const uuid = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const positive = (v: unknown): v is string => typeof v === "string" && /^[1-9]\d*$/.test(v) && Number.isSafeInteger(Number(v));
const digest = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
const text = (v: unknown): v is string => typeof v === "string" && !!v.trim();
/** Exact DATA scalar: signed decimal Unix-epoch microseconds, as a JSON string.
 * SQL can reproduce it as ((extract(epoch from value)*1000000)::bigint)::text.
 * Input must retain <=6 fractional digits and an explicit zone accepted by the
 * shared database clock parser. No host timezone or millisecond rounding. */
export function contactTimestampScalar(value: unknown): string | null {
  return databaseTimestampMicros(value)?.toString() ?? null;
}
const instant = (v: unknown): v is string => contactTimestampScalar(v) !== null;
// Occurrence-local Gregorian dates, not instants: four-digit years 0001..9999.
const date = (v: unknown): v is string => {
  if (typeof v !== "string" || v.startsWith("0000-")) return false;
  try { assertIsoDate(v); return true; } catch { return false; }
};
/** every/some/map skip holes. Inspect every own index before using them so a
 * missing captured row can never encode as an empty relationship collection. */
const dense = (v: unknown): v is readonly unknown[] => {
  if (!Array.isArray(v)) return false;
  for (let i = 0; i < v.length; i++) if (!Object.hasOwn(v, i)) return false;
  return true;
};
const order = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
const profile = (v: ContactProfileFact) => v && uuid(v.personId) && text(v.givenName)
  && (v.birthDate === null || date(v.birthDate))
  && ["record", "claimed"].includes(v.accountState) && positive(v.revision);
const membership = (v: ContactMembershipFact) => v && uuid(v.personId) && positive(v.revision)
  && dense(v.capabilities) && v.capabilities.every(text)
  && new Set(v.capabilities).size === v.capabilities.length && v.capabilities.includes("member");

/** Pure validation/encoding only: a caller-supplied frame confers no authority.
 * Current source readers use actual rows and compare this same convention with
 * stored grants; legacy arbitrary opaque strings intentionally cannot match. */
export function deriveContactScopeRevisions(submitted: Readonly<ContactScopeRevisionFacts>): ContactScopeRevisions | null {
  let f: ContactScopeRevisionFacts;
  try { f = structuredClone(submitted); } catch { return null; }
  if (!f || ![f.tenantId,f.occurrenceId,f.planId,f.assignmentId,f.driverPersonId].every(uuid)
    || !positive(f.occurrenceRevision) || !positive(f.planRevision) || !profile(f.subject) || !profile(f.owner)
    || !membership(f.driverMembership) || f.driverMembership.personId !== f.driverPersonId
    || (f.ownerMembership !== null && (!membership(f.ownerMembership) || f.ownerMembership.personId !== f.owner.personId))
    || !digest(f.configurationIdentity) || !f.contact || !uuid(f.contact.contactId)
    || f.contact.personId !== f.owner.personId || !positive(f.contact.revision)
    || typeof f.contact.value !== "string" || !/^\+[1-9][0-9]{6,14}$/.test(f.contact.value) || !["verified","unverified"].includes(f.contact.state)
    || typeof f.contact.signIn !== "boolean" || !instant(f.contact.createdAt)
    || !date(f.onDate) || !dense(f.guardians) || !dense(f.households)) return null;
  let subjectAge: number, ownerAge: number;
  try {
    assertIsoDate(f.onDate);
    if (f.subject.birthDate === null || f.owner.birthDate === null) return null;
    assertIsoDate(f.subject.birthDate); assertIsoDate(f.owner.birthDate);
    subjectAge = ageOn(f.subject.birthDate,f.onDate); ownerAge = ageOn(f.owner.birthDate,f.onDate);
  } catch { return null; }
  if (subjectAge < 0 || ownerAge < 18) return null;
  if (f.guardians.some(g => !g || !uuid(g.linkId) || !uuid(g.adultId) || g.minorId !== f.subject.personId
    || g.adultId === g.minorId || !["proposed","accepted","declined","removed","disputed"].includes(g.state)
    || (g.acceptedAt !== null && !instant(g.acceptedAt)) || (g.endedAt !== null && !instant(g.endedAt))
    || (g.state === "accepted" && (!g.acceptedAt || g.endedAt !== null)))
    || new Set(f.guardians.map(g=>g.linkId)).size !== f.guardians.length) return null;
  const persons = new Set([f.subject.personId,f.owner.personId,f.driverPersonId]);
  if (f.households.some(h => !h || !persons.has(h.personId) || !uuid(h.householdId) || !positive(h.householdRevision)
    || !date(h.joinedOn) || (h.leftOn !== null && !date(h.leftOn)))
    || new Set(f.households.map(h=>`${h.personId}/${h.householdId}`)).size !== f.households.length) return null;
  const accepted = f.guardians.filter(g=>g.state === "accepted");
  if (f.routeKind === "direct") {
    if (subjectAge < 18 || f.owner.personId !== f.subject.personId || f.acceptedLeader !== null) return null;
  } else if (f.routeKind === "guardian") {
    if (subjectAge >= 18 || f.owner.personId === f.subject.personId || f.acceptedLeader !== null
      || accepted.filter(g=>g.adultId === f.owner.personId).length !== 1
      || f.guardians.some(g=>g.adultId===f.owner.personId && (g.state==="disputed" || g.state==="proposed"))) return null;
  } else if (f.routeKind === "leader") {
    const d = f.acceptedLeader;
    if (subjectAge >= 18 || accepted.length !== 0 || !d || d.subjectPersonId !== f.subject.personId
      || d.contactOwnerPersonId !== f.owner.personId || d.contactId !== f.contact.contactId
      || d.configurationIdentity !== f.configurationIdentity || !digest(d.policyDigest)
      || !f.ownerMembership?.capabilities.includes("super-leader") || f.owner.personId===f.subject.personId) return null;
  } else return null;
  // This closed DATA representation contains only validated JSON-safe scalars,
  // dense arrays and fresh records. Never hash submitted objects or bigint.
  // Runtime extras such as an SMS preference/observation clock cannot widen or
  // perturb this witness; the captured frame still confers no authority.
  const p = (v: ContactProfileFact) => ({personId:v.personId,givenName:v.givenName,birthDate:v.birthDate,accountState:v.accountState,revision:v.revision});
  const m = (v: ContactMembershipFact | null) => v ? {personId:v.personId,revision:v.revision,capabilities:[...v.capabilities].sort()} : null;
  const guardians = f.guardians.map(g=>({linkId:g.linkId,adultId:g.adultId,minorId:g.minorId,state:g.state,
    acceptedAt:g.acceptedAt===null?null:contactTimestampScalar(g.acceptedAt),endedAt:g.endedAt===null?null:contactTimestampScalar(g.endedAt)})).sort((a,b)=>order(a.linkId,b.linkId));
  const households = f.households.map(h=>({personId:h.personId,householdId:h.householdId,joinedOn:h.joinedOn,leftOn:h.leftOn,householdRevision:h.householdRevision})).sort((a,b)=>order(`${a.personId}/${a.householdId}`,`${b.personId}/${b.householdId}`));
  const contact = {contactId:f.contact.contactId,personId:f.contact.personId,revision:f.contact.revision,value:f.contact.value,
    state:f.contact.state,signIn:f.contact.signIn,createdAt:contactTimestampScalar(f.contact.createdAt)};
  const scope = {tenantId:f.tenantId,occurrenceId:f.occurrenceId,occurrenceRevision:f.occurrenceRevision,planId:f.planId,
    planRevision:f.planRevision,assignmentId:f.assignmentId,subjectPersonId:f.subject.personId,driverPersonId:f.driverPersonId};
  const authorityRevision = canonicalDigest({schema:"seats.assignment-contact-authority.v1",scope,onDate:f.onDate,
    routeKind:f.routeKind,subject:p(f.subject),owner:p(f.owner),contact,driverMembership:m(f.driverMembership),
    ownerMembership:m(f.ownerMembership),guardians,households,acceptedLeader:f.acceptedLeader===null?null:{
      subjectPersonId:f.acceptedLeader.subjectPersonId,contactOwnerPersonId:f.acceptedLeader.contactOwnerPersonId,
      contactId:f.acceptedLeader.contactId,configurationIdentity:f.acceptedLeader.configurationIdentity,policyDigest:f.acceptedLeader.policyDigest},configurationIdentity:f.configurationIdentity});
  return Object.freeze({contactRevision:f.contact.revision,authorityRevision,
    sourceRef:"canonical:assignment-contact-scope.v1",sourceRevision:canonicalDigest({schema:"seats.assignment-contact-source.v1",scope,authorityRevision})});
}
