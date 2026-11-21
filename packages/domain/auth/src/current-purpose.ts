/** Current server session -> person -> ward/action authority in caller's Tx.
 * No grant substitutes for driver eligibility, all-ward facts or publication locks.
 */
import { createHash } from "node:crypto";
import { databaseTimestampMicros } from "../../../shared/src/database-clock.ts";
import { types } from "node:util";
import { readMemberSessionFactor, type MemberSessionFactorWitness } from "./member-session-factor.ts";
import type { Tx } from "@seats/db";
import type { AuthorizedContext } from "@seats/shared";
import { isScopedPurpose, normalizeScopedPurposeScope, readScopedPurposeAuthority,
  type ScopedMemberPurpose, type ScopedPurposeScope, type ScopedAuthorityWitness, type AssistedFullCommandScope } from "./scoped-purpose.ts";
export type { ScopedMemberPurpose, ScopedPurposeScope, AssistedLegacyCommandScope, AssistedFullCommandScope } from "./scoped-purpose.ts";
export type LegacyMemberPurpose = "request-own" | "household-request" | "offer-own" | "join-approval" | "leader-board" | "publish-plan" | "create-event" | "revise-event" | "cancel-event" | "calendar-read" | "block-own" | "block-leader" | "history-own" | "governance-manage" | "accept-policy" | "profile-own" | "household-manage" | "consent-own" | "consent-record" | "membership-manage";
export type MemberPurpose = LegacyMemberPurpose | ScopedMemberPurpose;
/** Ordinary WP02 and WP10 purposes are only the live ward prerequisite.
 * profile-own/household-manage/consent-own require current membership;
 * consent-record/membership-manage additionally require current super-leader.
 * These names confer no subject, household, guardian, roster or entry authority. Current subject,
 * creator, household/guardian/named-contact and effective seat/source rules
 * remain mandatory inside each protected reader/command; a purpose grant does
 * not enumerate other members or confer historical analytics. */
export interface ServerSessionIdentity { userId: string; sessionId: string }
export interface LegacyPurposeScope { tenantId: string; purpose: LegacyMemberPurpose; occurrenceId?: string }
export type PurposeScope = LegacyPurposeScope | ScopedPurposeScope;
export interface CurrentPurposeGrant {
  tenantId: string; principalId: string; purpose: MemberPurpose; occurrenceId: string | null;
  authorityRevision: string; tenantVersion: string;
  /** Present only for a new scoped purpose; descriptive fields alone are not a grant. */
  scope?: Readonly<ScopedPurposeScope>;
}
export type PurposeAuthorization = { ok: true; actor: AuthorizedContext; grant: Readonly<CurrentPurposeGrant> }
  | { ok: false; family: "forbidden"; message: "That is not available." };
const denied = (): PurposeAuthorization => ({ ok: false, family: "forbidden", message: "That is not available." });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PURPOSES: readonly MemberPurpose[] = ["request-own", "household-request", "offer-own", "join-approval", "leader-board", "publish-plan", "create-event", "revise-event", "cancel-event", "calendar-read", "block-own", "block-leader", "history-own", "governance-manage", "accept-policy", "profile-own", "household-manage", "consent-own", "consent-record", "membership-manage"];
const LEADER: readonly MemberPurpose[] = ["join-approval", "leader-board", "publish-plan", "create-event", "revise-event", "cancel-event", "block-leader", "governance-manage", "consent-record", "membership-manage"];
const TENANT = "NULLIF(current_setting('seats.tenant_id', true), '')::uuid";
const APPLY = Reflect.apply;
const IS_PROXY = types.isProxy;
/** Session/scope selectors are own DATA captured once, never getters. Legacy
 * unrelated fields remain irrelevant; strict scoped shapes are checked below. */
function ownData(value: unknown, key: string): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value) || IS_PROXY(value)) return undefined;
  const d = Object.getOwnPropertyDescriptor(value, key);
  return d && d.enumerable && Object.hasOwn(d, "value") ? d.value : undefined;
}
function queryIsCurrent(tx: Tx, query: Tx["query"]): boolean {
  if (IS_PROXY(tx)) return false;
  const d = Object.getOwnPropertyDescriptor(tx, "query");
  return !!d && Object.hasOwn(d, "value") && d.value === query;
}
function legacyScope(input: unknown): Readonly<LegacyPurposeScope> | null {
  const tenantId = ownData(input, "tenantId"), purpose = ownData(input, "purpose"), occurrenceId = ownData(input, "occurrenceId");
  if (typeof tenantId !== "string" || !UUID.test(tenantId) || typeof purpose !== "string" || !PURPOSES.includes(purpose as LegacyMemberPurpose)
    || (occurrenceId !== undefined && (typeof occurrenceId !== "string" || !UUID.test(occurrenceId)))) return null;
  if (input && typeof input === "object" && Object.hasOwn(input, "occurrenceId")) {
    const d = Object.getOwnPropertyDescriptor(input, "occurrenceId");
    if (!d || !d.enumerable || !Object.hasOwn(d, "value")) return null;
  }
  return Object.freeze({ tenantId: tenantId.toLowerCase(), purpose: purpose as LegacyMemberPurpose,
    ...(typeof occurrenceId === "string" ? { occurrenceId: occurrenceId.toLowerCase() } : {}) });
}
interface PurposeBinding { tx: Tx; identity: Readonly<ServerSessionIdentity>; scope: PurposeScope; query: Tx["query"];
 member: Readonly<MemberSessionFactorWitness> | null; membershipRevision: string | null; source: Readonly<ScopedAuthorityWitness> | null }
const bindings = new WeakMap<object, PurposeBinding>();
export class CurrentAuthorityUnavailableError extends Error {
  constructor() { super("Current authority storage is unavailable; transaction rollback required."); }
}

/** Invoke the original function on the original Tx through every await. This
 * is not a proxy/wrapper Tx: canonical SQL cannot transiently switch readers. */
function originalRead<T extends Record<string, unknown>>(tx: Tx, query: Tx["query"], sql: string, params: readonly unknown[] = []): Promise<T[]> {
  return APPLY(query, tx, [sql, params]) as Promise<T[]>;
}
function snapshotCapabilities(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const d = Object.getOwnPropertyDescriptor(value, String(i));
    if (!d || !Object.hasOwn(d, "value") || typeof d.value !== "string" || !d.value.trim() || d.value !== d.value.trim()) return null;
    out.push(d.value);
  }
  return out;
}
export async function liveServerSession(tx: Tx, identity: ServerSessionIdentity): Promise<{ id: string; user_id: string; expires_at: string } | null> {
  const user = ownData(identity, "userId"), session = ownData(identity, "sessionId"), selectedQuery = ownData(tx, "query");
  if (typeof selectedQuery !== "function" || IS_PROXY(selectedQuery)) return null;
  const query = selectedQuery as Tx["query"];
  if (typeof user !== "string" || !UUID.test(user) || typeof session !== "string" || !UUID.test(session)) return null;
  // Same canonical all-writer authority helper; actual app has SELECT-only
  // membership/person_auth_link. Never fabricate FOR SHARE/UPDATE privileges.
  let locks: Array<{ locked: boolean }>;
  try { locks = await originalRead(tx, query, `SELECT seats_lock_current_authority($1::uuid,$2::uuid) AS locked`,
    [session.toLowerCase(), user.toLowerCase()]); }
  catch { throw new CurrentAuthorityUnavailableError(); }
  if (!queryIsCurrent(tx, query) || locks.length !== 1 || locks[0]?.locked !== true) return null;
  const rows = await originalRead<{ id: string; user_id: string; expires_at: string }>(tx, query,
    `SELECT id::text, user_id::text, expires_at::text FROM identity_session
     WHERE id = $1::uuid AND user_id = $2::uuid AND expires_at > clock_timestamp()`,
    [session.toLowerCase(), user.toLowerCase()]);
  const row = rows[0];
  return queryIsCurrent(tx, query) && rows.length === 1 && row?.id === session.toLowerCase() && row.user_id === user.toLowerCase()
    && typeof row.expires_at === "string" ? Object.freeze({ id: row.id, user_id: row.user_id, expires_at: row.expires_at }) : null;
}

/** Identity originates from shared AuthContext.session, not browser fields.
 * Recheck stored session against DB clock and current identity link/membership.
 * Stored super-leader is ward-scoped. Unsupported narrower seats remain denied
 * until actual effective-dated scoped storage is integrated; no worker grant here.
 */
export async function authorizeCurrentPurpose(tx: Tx, identity: ServerSessionIdentity, input: PurposeScope): Promise<PurposeAuthorization> {
  const userId = ownData(identity, "userId"), sessionId = ownData(identity, "sessionId"), purpose = ownData(input, "purpose");
  if (typeof userId !== "string" || !UUID.test(userId) || typeof sessionId !== "string" || !UUID.test(sessionId)) return denied();
  const scoped = isScopedPurpose(purpose);
  const scope: Readonly<PurposeScope> | null = scoped ? normalizeScopedPurposeScope(input) : legacyScope(input);
  if (!scope) return denied();
  const selectedQuery = ownData(tx, "query");
  if (typeof selectedQuery !== "function" || IS_PROXY(selectedQuery)) return denied();
  const query = selectedQuery as Tx["query"];
  const session = Object.freeze({ userId: userId.toLowerCase(), sessionId: sessionId.toLowerCase() });
  const live = await liveServerSession(tx, session);
  if (!live || !queryIsCurrent(tx, query)) return denied();
  // The exact canonical actor/context RPCs are invoked through the captured
  // query. Convenience wrappers that re-read tx.query across awaits are unsafe.
  const actors = await originalRead<{ person_id: string; tenant_id: string; capabilities: string[] }>(tx, query,
    "SELECT person_id::text, tenant_id::text, capabilities FROM seats_authorize($1::uuid, $2::uuid)", [session.userId, scope.tenantId]);
  const stored = actors[0], actorCaps = snapshotCapabilities(stored?.capabilities);
  if (!queryIsCurrent(tx, query) || actors.length !== 1 || !stored || typeof stored.person_id !== "string" || !UUID.test(stored.person_id)
    || stored.tenant_id !== scope.tenantId || !actorCaps) return denied();
  const actor: AuthorizedContext = { actorId: stored.person_id, tenantId: stored.tenant_id, capabilities: actorCaps };
  if (!actor || actor.tenantId !== scope.tenantId || !actor.capabilities.includes("member")) return denied();
  if (LEADER.includes(scope.purpose) && !actor.capabilities.includes("super-leader")) return denied();
  await originalRead(tx, query, "SELECT seats_set_context($1::uuid, $2::uuid, $3::text)", [actor.tenantId, actor.actorId, actor.capabilities.join(",")]);
  if (!queryIsCurrent(tx, query)) return denied();
  const rows = await originalRead<{ capabilities: string[]; version: number; membership_revision: string | null }>(tx, query,
    `SELECT m.capabilities, s.version, to_jsonb(m)->>'revision' AS membership_revision
     FROM membership m JOIN tenant_stream s ON s.tenant_id = m.tenant_id
     WHERE m.tenant_id = ${TENANT} AND m.person_id = $1::uuid`, [actor.actorId],
  );
  const storedMember = rows[0], memberCaps = snapshotCapabilities(storedMember?.capabilities);
  if (!queryIsCurrent(tx, query) || rows.length !== 1 || !storedMember || !memberCaps) return denied();
  const current = Object.freeze({ capabilities: Object.freeze(memberCaps), version: storedMember.version, membership_revision: storedMember.membership_revision });
  if (!Number.isSafeInteger(current.version) || current.version < 0 || !current.capabilities.includes("member")
    || (LEADER.includes(scope.purpose) && !current.capabilities.includes("super-leader"))) return denied();
  if (scope.occurrenceId !== undefined) {
    const occurrences = await originalRead<{ occurrence_id: string }>(tx, query,
      `SELECT occurrence_id::text FROM occurrence WHERE tenant_id = ${TENANT} AND occurrence_id = $1::uuid`, [scope.occurrenceId],
    );
    if (!queryIsCurrent(tx, query) || occurrences.length !== 1 || occurrences[0]!.occurrence_id !== scope.occurrenceId) return denied();
  }
  // A shared primary phone session is not a selected human. Every protected
  // member purpose uses the ONE canonical24 classification/factor source;
  // missing storage must never make a shared account an individual fallback.
  // The actual narrow factor-authentication bootstrap deliberately precedes it.
  let memberSession: Readonly<MemberSessionFactorWitness> | null = null;
  if (scope.purpose !== "assisted-authenticate") {
    try { memberSession = await readMemberSessionFactor(tx, session, scope.tenantId, actor.actorId, live.expires_at); }
    catch { throw new CurrentAuthorityUnavailableError(); }
    if (!memberSession || !queryIsCurrent(tx, query)) return denied();
  }
  let source: Readonly<ScopedAuthorityWitness> | null = null;
  if (scoped) {
    try { source = await readScopedPurposeAuthority(tx, session, actor.actorId, scope as Readonly<ScopedPurposeScope>, live.expires_at); }
    catch { throw new CurrentAuthorityUnavailableError(); }
    if (!source || !queryIsCurrent(tx, query)) return denied();
    if ((scope.purpose === "governance-work" || scope.purpose === "governance-seat" || scope.purpose === "ride-outcome-command")
      && memberSession?.kind !== "individual") return denied();
    // New person/roster authority must agree with the ONE actual account
    // classification. A shared session never falls back to an individual, and
    // a different selected human/generation cannot borrow this source witness.
    const fullCommand = scope.purpose === "assisted-command" && scope.action !== undefined;
    if (scope.purpose === "request-person-control" || scope.purpose === "companionship-own-request" || scope.purpose === "assisted-factor-command" || fullCommand) {
      if (!memberSession) return denied();
      if (memberSession.kind === "individual") {
        if (scope.purpose === "companionship-own-request" || source.actingOccupantId !== null || source.secondFactorGeneration !== null) return denied();
      } else if (source.actingOccupantId !== memberSession.actingOccupantId || source.secondFactorGeneration !== memberSession.generation
        || (scope.purpose === "companionship-own-request" && memberSession.companionshipId !== scope.companionshipId)) return denied();
      if (fullCommand && source.authorityKind === "acting-companionship"
        && (memberSession.kind !== "companionship" || source.sourceRef !== "assisted24:command-factor:" + memberSession.companionshipId)) return denied();
    }
  }
  // Every purpose is an original-query capability, including the ordinary WP02
  // prerequisite. A rebound query method must not inherit an earlier grant.
  if (!queryIsCurrent(tx, query)) return denied();
  const grant = Object.freeze({ tenantId: scope.tenantId, principalId: actor.actorId, purpose: scope.purpose,
    occurrenceId: scope.occurrenceId ?? null, tenantVersion: String(current.version),
    authorityRevision: createHash("sha256").update(JSON.stringify({ scope, person: actor.actorId, session: session.sessionId,
      user: session.userId, expires: live.expires_at, membershipRevision: current.membership_revision ?? null,
      capabilities: [...current.capabilities].sort(), version: current.version,
      ...(memberSession === null ? {} : { memberSession }),
      ...(source === null ? {} : { scopedAuthority: source }) })).digest("hex"),
    ...(scoped ? { scope: scope as Readonly<ScopedPurposeScope> } : {}) });
  bindings.set(grant, { tx, identity: session, scope: scope as PurposeScope, query, member: memberSession, membershipRevision: current.membership_revision ?? null, source });
  return { ok: true, actor: { ...actor, capabilities: [...current.capabilities] }, grant };
}

/** Use under final command locks. Same-Tx alone does not prove current visibility
 * after lock waits; isolation/lock ordering is consumer's integration obligation.
 * Cross-Tx, operation, occurrence or serialized/copied grants fail closed.
 */
export async function recheckCurrentPurpose(tx: Tx, grant: Readonly<CurrentPurposeGrant>, expected: PurposeScope): Promise<boolean> {
  const bound = bindings.get(grant);
  if (!bound || bound.tx !== tx || !queryIsCurrent(tx, bound.query)) return false;
  const expectedScope = isScopedPurpose(grant.purpose) ? normalizeScopedPurposeScope(expected) : legacyScope(expected);
  if (!expectedScope || expectedScope.tenantId !== grant.tenantId || expectedScope.purpose !== grant.purpose
    || (expectedScope.occurrenceId ?? null) !== grant.occurrenceId) return false;
  if (isScopedPurpose(grant.purpose) && JSON.stringify(expectedScope) !== JSON.stringify(bound.scope)) return false;
  const current = await authorizeCurrentPurpose(tx, bound.identity, bound.scope);
  return current.ok && current.grant.principalId === grant.principalId && current.grant.authorityRevision === grant.authorityRevision;
}

/** PREWRITE ONLY, narrow OWN roster or personal request-control source identity DATA. This is neither a
 * fresh grant nor permission to call a business reader. Consumers retain their
 * actual OWN grant, original Tx/query and stable-factor checks around reads. */
export async function recheckCurrentPurposeSourceIdentity(tx: Tx, grant: Readonly<CurrentPurposeGrant>,
 expected: Extract<ScopedPurposeScope, { purpose: "companionship-own-request" | "request-person-control" }>): Promise<Readonly<ServerSessionIdentity> | null> {
  const bound = bindings.get(grant), scope = normalizeScopedPurposeScope(expected);
  if (!bound || !scope || (scope.purpose !== "companionship-own-request" && scope.purpose !== "request-person-control")
    || bound.tx !== tx || !queryIsCurrent(tx, bound.query)) return null;
  if (!await recheckCurrentPurpose(tx, grant, scope) || !queryIsCurrent(tx, bound.query)) return null;
  return bound.identity;
}


export interface AssistedCommandAuthoritySnapshot {
 readonly identity: Readonly<ServerSessionIdentity>;
 readonly member: Readonly<Pick<MemberSessionFactorWitness,"kind"|"companionshipId"|"generation"|"verificationId"|"actingOccupantId"|"credentialVersion">>;
 readonly membershipRevision: string; readonly authorityKind: string; readonly authorityRef: string;
 readonly validUntil: string; readonly tenantVersion: string; readonly scope: Readonly<AssistedFullCommandScope>;
}
function memberBasis(member: Readonly<MemberSessionFactorWitness>): AssistedCommandAuthoritySnapshot["member"] {
 return Object.freeze({kind:member.kind,companionshipId:member.companionshipId,generation:member.generation,
  verificationId:member.verificationId,actingOccupantId:member.actingOccupantId,credentialVersion:member.credentialVersion});
}
/** PRELOSS auth metadata only, from an actual current private FULL command
 * grant. No actor constructor, business payload or SQL callback is returned. */
export async function captureAssistedCommandAuthority(tx:Tx,grant:Readonly<CurrentPurposeGrant>,
 expected:AssistedFullCommandScope):Promise<Readonly<AssistedCommandAuthoritySnapshot>|null>{
 const b=bindings.get(grant),scope=normalizeScopedPurposeScope(expected);
 if(!b||b.tx!==tx||!queryIsCurrent(tx,b.query)||!scope||scope.purpose!=="assisted-command"||scope.action===undefined
  ||!b.member||!b.source||typeof b.membershipRevision!=="string"||!/^[1-9][0-9]*$/.test(b.membershipRevision)
  ||!await recheckCurrentPurpose(tx,grant,scope)||!queryIsCurrent(tx,b.query))return null;
 return Object.freeze({identity:b.identity,member:memberBasis(b.member),membershipRevision:b.membershipRevision,
  authorityKind:b.source.authorityKind,authorityRef:b.source.sourceRef,validUntil:databaseTimestampMicros(b.source.validUntil)! < databaseTimestampMicros(b.member.validUntil)! ? b.source.validUntil : b.member.validUntil,tenantVersion:grant.tenantVersion,scope});
}

/** Bounded fresh issuance only while authority is RETAINED. SQL source owns
 * the exact same-XID approval fence; household/confirmation retain actual
 * current permission. Transfer/pull/undo/claim and other purposes are excluded.
 * This does not prove a mutation/receipt happened and never revives the old
 * grant: the returned grant is independently issued from current fixed SQL. */
export async function reauthorizeRetainedAssistedPurpose(tx:Tx,original:Readonly<CurrentPurposeGrant>,
 expected:ScopedPurposeScope):Promise<PurposeAuthorization>{
 const b=bindings.get(original),scope=normalizeScopedPurposeScope(expected);
 if(!b||b.tx!==tx||!queryIsCurrent(tx,b.query)||!scope||!b.member||!b.source
  ||typeof b.membershipRevision!=="string"||!/^[1-9][0-9]*$/.test(b.membershipRevision)||JSON.stringify(scope)!==JSON.stringify(b.scope))return denied();
 const retained=(scope.purpose==="assisted-factor-command"&&scope.operation==="approve")
  ||(scope.purpose==="assisted-command"&&(scope.action==="create-household"||scope.action==="confirm-claim"));
 if(!retained)return denied();
 const fresh=await authorizeCurrentPurpose(tx,b.identity,scope);
 if(!fresh.ok||!queryIsCurrent(tx,b.query)||fresh.grant.principalId!==original.principalId)return denied();
 const current=bindings.get(fresh.grant);
 if(!current?.member||!current.source||current.membershipRevision!==b.membershipRevision
  ||current.source.authorityKind!==b.source.authorityKind||current.source.sourceRef!==b.source.sourceRef
  ||JSON.stringify(memberBasis(current.member))!==JSON.stringify(memberBasis(b.member)))return denied();
 return fresh;
}


export type GovernanceRoleLossScope = Extract<ScopedPurposeScope,{purpose:"governance-seat"}>;
export interface GovernanceRoleAuthoritySnapshot {
 readonly identity:Readonly<ServerSessionIdentity>;readonly sourceRevision:string;readonly wardRevision:string;
 readonly validUntil:string;readonly scope:Readonly<GovernanceRoleLossScope>;
}
/** PRELOSS source metadata for the separate exact role-removal continuation.
 * It never issues completion as a current business grant or exposes a reader. */
export async function captureGovernanceRoleAuthority(tx:Tx,grant:Readonly<CurrentPurposeGrant>,
 expected:GovernanceRoleLossScope):Promise<Readonly<GovernanceRoleAuthoritySnapshot>|null>{
 const b=bindings.get(grant),scope=normalizeScopedPurposeScope(expected);
 if(!b||b.tx!==tx||!queryIsCurrent(tx,b.query)||!scope||scope.purpose!=="governance-seat"
  ||(scope.operation!=="remove-holder"&&scope.operation!=="decline-handover")||b.member?.kind!=="individual"||!b.source
  ||!await recheckCurrentPurpose(tx,grant,scope)||!queryIsCurrent(tx,b.query))return null;
 return Object.freeze({identity:b.identity,sourceRevision:b.source.sourceRevision,wardRevision:b.source.authorityEpoch,scope,
  validUntil:databaseTimestampMicros(b.source.validUntil)!<databaseTimestampMicros(b.member.validUntil)!?b.source.validUntil:b.member.validUntil});
}
