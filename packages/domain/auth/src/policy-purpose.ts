/** Current global policy-operator authority, independent of ward membership.
 * Only a confirmed server session and its ORIGINAL Tx may issue this private
 * grant. It grants no member, household, contact, history or role-seat access. */
import { createHash } from "node:crypto";
import { types } from "node:util";
const APPLY = Reflect.apply;
const IS_PROXY = types.isProxy;
import type { Tx } from "@seats/db";
import { CurrentAuthorityUnavailableError, liveServerSession, type ServerSessionIdentity } from "./current-purpose.ts";
import { databaseTimestampISO, databaseTimestampMicros, observeDatabaseClockBatch } from "../../../shared/src/database-clock.ts";

export type PolicyPurpose = "read-policy" | "publish-policy" | "select-policy" | "accept-policy-operator";
export type PolicyPurposeScope =
  | { tenantId: string; purpose: "read-policy" }
  | { tenantId: string; purpose: Exclude<PolicyPurpose, "read-policy">; version: number; semanticDigest: string };
/** Descriptive DATA does not reproduce the private WeakMap grant. */
export interface CurrentPolicyPurposeGrant {
  readonly tenantId: string;
  readonly principalId: string;
  readonly purpose: PolicyPurpose;
  readonly scope: Readonly<PolicyPurposeScope>;
  readonly realPersonId: string;
  readonly authorityId: string;
  readonly authorityRef: string;
  readonly authorityRevision: string;
}
export type PolicyPurposeAuthorization = { ok: true; grant: Readonly<CurrentPolicyPurposeGrant> }
  | { ok: false; family: "forbidden"; message: "That is not available." };
const denied = (): PolicyPurposeAuthorization => ({ ok: false, family: "forbidden", message: "That is not available." });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DIGEST = /^[0-9a-f]{64}$/;
const uuid = (v: unknown): v is string => typeof v === "string" && UUID.test(v);
const text = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v === v.trim();
const record = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v) && !IS_PROXY(v);
function originalQuery(tx: Tx): Tx["query"] | null {
  if (!tx || typeof tx !== "object" || IS_PROXY(tx)) return null;
  const d = Object.getOwnPropertyDescriptor(tx, "query");
  return d && Object.hasOwn(d, "value") && typeof d.value === "function" && !IS_PROXY(d.value) ? d.value as Tx["query"] : null;
}
function queryIsCurrent(tx: Tx, query: Tx["query"]): boolean { return originalQuery(tx) === query; }
function ownData(value: Record<string, unknown>, key: string): unknown {
  const d = Object.getOwnPropertyDescriptor(value, key);
  return d && d.enumerable && Object.hasOwn(d, "value") ? d.value : undefined;
}
function exact(row: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Reflect.ownKeys(row);
  return own.length === keys.length && keys.every(key => {
    const field = Object.getOwnPropertyDescriptor(row, key);
    return field !== undefined && field.enumerable && Object.hasOwn(field, "value");
  });
}

/** Closed scope; no ward-purpose aliases, ignored extras or caller role DTO. */
export function normalizePolicyPurposeScope(value: unknown): Readonly<PolicyPurposeScope> | null {
  if (!record(value)) return null;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  // Inspect data fields once before any await; accessor-backed request objects
  // cannot change action/version/digest while a canonical authority lock waits.
  if (Reflect.ownKeys(value).some(key => typeof key !== "string" || !Object.hasOwn(descriptors[key]!, "value"))) return null;
  const tenantId = descriptors.tenantId?.value as unknown, purpose = descriptors.purpose?.value as unknown;
  if (!uuid(tenantId)) return null;
  if (purpose === "read-policy") {
    return exact(value, ["tenantId", "purpose"]) ? Object.freeze({ tenantId: tenantId.toLowerCase(), purpose }) : null;
  }
  if (purpose !== "publish-policy" && purpose !== "select-policy" && purpose !== "accept-policy-operator") return null;
  const version = descriptors.version?.value as unknown, semanticDigest = descriptors.semanticDigest?.value as unknown;
  if (!exact(value, ["tenantId", "purpose", "version", "semanticDigest"]) || typeof version !== "number"
    || !Number.isSafeInteger(version) || version < 1 || typeof semanticDigest !== "string" || !DIGEST.test(semanticDigest)) return null;
  return Object.freeze({ tenantId: tenantId.toLowerCase(), purpose, version, semanticDigest });
}

export const POLICY_PURPOSE_CLOCK_SQL = "SELECT clock_timestamp()::text AS observed_at /* policy-purpose:source-start */";
/** This fixed NEW31 function MUST remain operator-only. seats_policy_actor has
 * a member fallback and is intentionally not a source for this grant. Role,
 * session and link windows/revision/epoch are facts owned by that SQL function. */
export const POLICY_PURPOSE_AUTHORITY_SQL = `SELECT person_id::text,real_person_id,authority_id::text,authority_ref,site_administrator,
 authority_revision,authority_epoch,valid_until::text,session_id::text,user_id::text,tenant_id::text,clock_timestamp()::text AS checked_at,
 current_setting('transaction_isolation') AS isolation,current_user::text AS actor_role,session_user::text AS login_role
 FROM public.seats_read_policy_operator_authority($1::uuid,$2::uuid,$3::uuid)`;
const ROW_KEYS = ["person_id", "real_person_id", "authority_id", "authority_ref", "site_administrator",
  "authority_revision", "authority_epoch", "valid_until", "session_id", "user_id", "tenant_id", "checked_at", "isolation", "actor_role", "login_role"];
interface Witness {
  readonly personId: string; readonly realPersonId: string; readonly authorityId: string; readonly authorityRef: string;
  readonly sourceRevision: string; readonly authorityEpoch: string; readonly validUntil: string;
}
interface Binding {
  readonly tx: Tx; readonly query: Tx["query"]; readonly identity: Readonly<ServerSessionIdentity>;
  readonly scope: Readonly<PolicyPurposeScope>; readonly sessionExpiresAt: string; readonly witness: Readonly<Witness>;
}
const bindings = new WeakMap<object, Binding>();

async function currentWitness(tx: Tx, query: Tx["query"], identity: Readonly<ServerSessionIdentity>,
  scope: Readonly<PolicyPurposeScope>): Promise<{ witness: Readonly<Witness>; sessionExpiresAt: string } | null> {
  try {
    // Reuse the canonical all-authority mutex and actual original session read.
    // No authorizeActor, set-context, membership or tenant-stream query occurs.
    const session = await liveServerSession(tx, identity);
    if (!session || !queryIsCurrent(tx, query)) return null;
    const sessionExpiresAt = databaseTimestampISO(session.expires_at);
    const starts = await APPLY(query, tx, [POLICY_PURPOSE_CLOCK_SQL]) as Record<string, unknown>[];
    // Record every observed clock BEFORE row shape, role or context failure.
    // Invalid/backward clocks poison the shared ORIGINAL-Tx history across calls.
    const startClockOK = observeDatabaseClockBatch(tx, starts.map(row => record(row)
      ? Object.getOwnPropertyDescriptor(row, "observed_at")?.value as unknown : undefined));
    if (!startClockOK || !queryIsCurrent(tx, query) || starts.length !== 1 || !exact(starts[0]!, ["observed_at"]) || sessionExpiresAt === null) return null;
    const rows = await APPLY(query, tx, [POLICY_PURPOSE_AUTHORITY_SQL, [identity.sessionId, identity.userId, scope.tenantId]]) as Record<string, unknown>[];
    const finalClockOK = rows.length === 0 ? true : observeDatabaseClockBatch(tx, rows.map(row => record(row)
      ? Object.getOwnPropertyDescriptor(row, "checked_at")?.value as unknown : undefined));
    if (!finalClockOK || !queryIsCurrent(tx, query) || rows.length !== 1) return null;
    const row = rows[0]!;
    if (!record(row) || !exact(row, ROW_KEYS) || row.actor_role !== "seats_app" || row.login_role !== "seats_app" || row.isolation !== "read committed"
      || row.session_id !== identity.sessionId || row.user_id !== identity.userId || row.tenant_id !== scope.tenantId
      || row.site_administrator !== true || !uuid(row.person_id) || row.person_id !== row.person_id.toLowerCase()
      || !uuid(row.authority_id) || row.authority_id !== row.authority_id.toLowerCase() || !text(row.real_person_id)
      || !text(row.authority_ref) || !text(row.authority_revision) || !DIGEST.test(row.authority_revision)
      || !text(row.authority_epoch) || !DIGEST.test(row.authority_epoch)) return null;
    const checked = databaseTimestampMicros(row.checked_at), expiry = databaseTimestampMicros(row.valid_until);
    const sessionExpiry = databaseTimestampMicros(sessionExpiresAt);
    if (checked === null || expiry === null || sessionExpiry === null || expiry <= checked || expiry > sessionExpiry || sessionExpiry <= checked) return null;
    return { sessionExpiresAt, witness: Object.freeze({ personId: row.person_id, realPersonId: row.real_person_id,
      authorityId: row.authority_id, authorityRef: row.authority_ref, sourceRevision: row.authority_revision,
      authorityEpoch: row.authority_epoch, validUntil: databaseTimestampISO(row.valid_until)! }) };
  } catch {
    // SQL failure can leave PostgreSQL aborted. Never retry here, switch source,
    // or turn the missing/unsupported function into a boolean allow/denial.
    throw new CurrentAuthorityUnavailableError();
  }
}

function fingerprint(identity: Readonly<ServerSessionIdentity>, scope: Readonly<PolicyPurposeScope>,
  current: { witness: Readonly<Witness>; sessionExpiresAt: string }): string {
  return createHash("sha256").update(JSON.stringify({ identity, scope, sessionExpiresAt: current.sessionExpiresAt,
    witness: current.witness })).digest("hex");
}

/** Identity must come from genuine server AuthContext.currentSession/canonical
 * resolution. This helper cannot establish cookie provenance for an adapter. */
export async function authorizeCurrentPolicyPurpose(tx: Tx, originalServerSessionIdentity: ServerSessionIdentity,
  strictPolicyScope: PolicyPurposeScope): Promise<PolicyPurposeAuthorization> {
  const query = originalQuery(tx);
  if (!query || !record(originalServerSessionIdentity)) return denied();
  const userId = ownData(originalServerSessionIdentity, "userId"), sessionId = ownData(originalServerSessionIdentity, "sessionId");
  const scope = normalizePolicyPurposeScope(strictPolicyScope);
  if (!uuid(userId) || !uuid(sessionId) || !scope) return denied();
  const identity = Object.freeze({ userId: userId.toLowerCase(), sessionId: sessionId.toLowerCase() });
  const current = await currentWitness(tx, query, identity, scope);
  if (!current || !queryIsCurrent(tx, query)) return denied();
  const grant = Object.freeze({ tenantId: scope.tenantId, principalId: current.witness.personId, purpose: scope.purpose, scope,
    realPersonId: current.witness.realPersonId, authorityId: current.witness.authorityId, authorityRef: current.witness.authorityRef,
    authorityRevision: fingerprint(identity, scope, current) });
  bindings.set(grant, { tx, query, identity, scope, ...current });
  return { ok: true, grant };
}

/** Re-read actual session and operator source under consumer's final command
 * locks. Copies/JSON, changed scope, a new Tx or swapped transport cannot recheck. */
export async function recheckCurrentPolicyPurpose(tx: Tx, issuedGrant: Readonly<CurrentPolicyPurposeGrant>,
  expectedScope: PolicyPurposeScope): Promise<boolean> {
  if (!record(issuedGrant)) return false;
  const bound = bindings.get(issuedGrant), scope = normalizePolicyPurposeScope(expectedScope);
  if (!bound || bound.tx !== tx || !queryIsCurrent(tx, bound.query) || !scope || JSON.stringify(scope) !== JSON.stringify(bound.scope)) return false;
  const current = await currentWitness(tx, bound.query, bound.identity, bound.scope);
  return current !== null && queryIsCurrent(tx, bound.query) && fingerprint(bound.identity, bound.scope, current) === issuedGrant.authorityRevision;
}
