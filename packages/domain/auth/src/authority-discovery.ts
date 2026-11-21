/** Auth metadata only. This private capability grants no own-ID, roster,
 * factor, contact or business access. Source30 must check its current journal
 * head before source24's fixed own-companionship-ID query. */
import { createHash } from "node:crypto";
import { types } from "node:util";
import type { Tx } from "@seats/db";
import { liveServerSession, CurrentAuthorityUnavailableError, type ServerSessionIdentity } from "./current-purpose.ts";
import { databaseTimestampMicros, databaseTimestampISO, observeDatabaseClockBatch } from "../../../shared/src/database-clock.ts";

export interface AuthorityDiscoveryScope { readonly tenantId: string; readonly purpose: "assisted-own-scope" }
export interface AuthorityDiscoveryGrant {
  readonly mode: "member";
  readonly tenantId: string;
  readonly principalId: string;
  readonly authorityRevision: string;
  readonly validUntil: string;
}
export type AuthorityDiscoveryAuthorization = { ok: true; grant: Readonly<AuthorityDiscoveryGrant> } | { ok: false };
export const AUTHORITY_DISCOVERY_CLOCK_SQL = "SELECT clock_timestamp()::text AS observed_at /* authority-discovery:auth-metadata */";
/** Temporary metadata selectors only. The principal/capability business channel
 * stays empty and every path clears all three before returning a result. */
export const AUTHORITY_DISCOVERY_TENANT_CONTEXT_SQL = `SELECT
  set_config('seats.tenant_id',$1::text,true) AS tenant,
  set_config('seats.actor_id','',true) AS actor,
  set_config('seats.capabilities','',true) AS capabilities /* authority-discovery:metadata-context */`;
export const AUTHORITY_DISCOVERY_CLEAR_CONTEXT_SQL = `SELECT
  set_config('seats.tenant_id','',true) AS tenant,
  set_config('seats.actor_id','',true) AS actor,
  set_config('seats.capabilities','',true) AS capabilities /* authority-discovery:clear-context */`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const APPLY = Reflect.apply;
const IS_PROXY = types.isProxy;
function data(value: unknown, key: string): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value) || IS_PROXY(value)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor?.enumerable && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
}
export function normalizeAuthorityDiscoveryScope(value: unknown): Readonly<AuthorityDiscoveryScope> | null {
  if (!value || typeof value !== "object" || Array.isArray(value) || IS_PROXY(value) || Reflect.ownKeys(value).length !== 2) return null;
  const tenantId = data(value, "tenantId");
  if (typeof tenantId !== "string" || !UUID.test(tenantId) || data(value, "purpose") !== "assisted-own-scope") return null;
  return Object.freeze({ tenantId: tenantId.toLowerCase(), purpose: "assisted-own-scope" });
}
interface QueryBinding { readonly tx: Tx; readonly query: Tx["query"]; readonly descriptor: PropertyDescriptor }
function capture(tx: Tx): QueryBinding | null {
  if (!tx || typeof tx !== "object" || IS_PROXY(tx)) return null;
  const descriptor = Object.getOwnPropertyDescriptor(tx, "query");
  if (!descriptor || !Object.hasOwn(descriptor, "value") || typeof descriptor.value !== "function" || IS_PROXY(descriptor.value)) return null;
  return { tx, query: descriptor.value as Tx["query"], descriptor };
}
function intact(binding: QueryBinding): boolean {
  if (IS_PROXY(binding.tx)) return false;
  const descriptor = Object.getOwnPropertyDescriptor(binding.tx, "query");
  return !!descriptor && Object.hasOwn(descriptor, "value") && descriptor.value === binding.query
    && descriptor.writable === binding.descriptor.writable && descriptor.enumerable === binding.descriptor.enumerable
    && descriptor.configurable === binding.descriptor.configurable;
}
async function read<T extends Record<string, unknown>>(binding: QueryBinding, sql: string, params?: readonly unknown[]): Promise<T[]> {
  if (!intact(binding)) throw new CurrentAuthorityUnavailableError();
  const rows = await APPLY(binding.query, binding.tx, params === undefined ? [sql] : [sql, params]) as T[];
  if (!intact(binding)) throw new CurrentAuthorityUnavailableError();
  return rows;
}
function capabilities(value: unknown): readonly string[] | null {
  if (!Array.isArray(value) || IS_PROXY(value)) return null;
  const result: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(i));
    if (!descriptor || !Object.hasOwn(descriptor, "value") || typeof descriptor.value !== "string"
      || !descriptor.value || descriptor.value !== descriptor.value.trim()) return null;
    result.push(descriptor.value);
  }
  return Object.freeze(result);
}
const bindings = new WeakMap<object, {
  readonly query: QueryBinding;
  readonly identity: Readonly<ServerSessionIdentity>;
  readonly scope: Readonly<AuthorityDiscoveryScope>;
}>();

export async function authorizeCurrentAuthorityDiscovery(tx: Tx, actualIdentity: ServerSessionIdentity,
  submitted: AuthorityDiscoveryScope): Promise<AuthorityDiscoveryAuthorization> {
  const scope = normalizeAuthorityDiscoveryScope(submitted), user = data(actualIdentity, "userId"), session = data(actualIdentity, "sessionId");
  if (!scope || typeof user !== "string" || !UUID.test(user) || typeof session !== "string" || !UUID.test(session)) return { ok: false };
  const query = capture(tx);
  if (!query) return { ok: false };
  const identity = Object.freeze({ userId: user.toLowerCase(), sessionId: session.toLowerCase() });
  try {
    const live = await liveServerSession(tx, identity);
    if (!live || !intact(query)) return { ok: false };
    // Both RPCs use the original query body and transaction. Generic helpers
    // would reread tx.query after canonical authority lock waits.
    const actors = await read(query, "SELECT person_id::text, tenant_id::text, capabilities FROM seats_authorize($1::uuid, $2::uuid)",
      [identity.userId, scope.tenantId]);
    if (actors.length !== 1) return { ok: false };
    const principal = data(actors[0], "person_id"), actorTenant = data(actors[0], "tenant_id"), actorCapabilities = capabilities(data(actors[0], "capabilities"));
    if (typeof principal !== "string" || !UUID.test(principal) || actorTenant !== scope.tenantId || !actorCapabilities?.includes("member")) return { ok: false };
    const principalId = principal.toLowerCase();
    const selected = await read(query, AUTHORITY_DISCOVERY_TENANT_CONTEXT_SQL, [scope.tenantId]);
    if (selected.length !== 1 || data(selected[0], "tenant") !== scope.tenantId || data(selected[0], "actor") !== ""
      || data(selected[0], "capabilities") !== "") throw new CurrentAuthorityUnavailableError();
    const rows = await read(query, `SELECT m.capabilities,to_jsonb(m)->>'revision' AS membership_revision,s.version
      FROM public.membership m JOIN public.tenant_stream s ON s.tenant_id=m.tenant_id
      WHERE m.tenant_id=$1::uuid AND m.person_id=$2::uuid`, [scope.tenantId, principalId]);
    if (rows.length !== 1) return { ok: false };
    const memberCapabilities = capabilities(data(rows[0], "capabilities")), revision = data(rows[0], "membership_revision"), version = data(rows[0], "version");
    if (!memberCapabilities?.includes("member") || typeof version !== "number" || !Number.isSafeInteger(version) || version < 0
      || typeof revision !== "string" || !/^[1-9]\d*$/.test(revision)) return { ok: false };
    const clocks = await read(query, AUTHORITY_DISCOVERY_CLOCK_SQL);
    if (clocks.length !== 1) return { ok: false };
    const observedAt = data(clocks[0], "observed_at"), expiry = databaseTimestampMicros(live.expires_at), now = databaseTimestampMicros(observedAt);
    if (typeof observedAt !== "string" || expiry === null || now === null || expiry <= now
      || !observeDatabaseClockBatch(tx, [observedAt]) || !intact(query)) return { ok: false };
    const grant = Object.freeze({ mode: "member" as const, tenantId: scope.tenantId, principalId,
      validUntil: databaseTimestampISO(live.expires_at)!,
      authorityRevision: createHash("sha256").update(JSON.stringify({ scope, identity, principalId, expires: live.expires_at,
        membershipRevision: revision, version, capabilities: [...memberCapabilities].sort() })).digest("hex") });
    bindings.set(grant, { query, identity, scope });
    return { ok: true, grant };
  } catch { throw new CurrentAuthorityUnavailableError(); }
  finally {
    // Even a live-session denial or failed metadata lookup must not retain an
    // earlier discovery context. Lost cleanup certainty requires Tx rollback;
    // no private grant/false result may escape as a confirmed safe return.
    try {
      const cleared = await read(query, AUTHORITY_DISCOVERY_CLEAR_CONTEXT_SQL);
      if (cleared.length !== 1 || data(cleared[0], "tenant") !== "" || data(cleared[0], "actor") !== ""
        || data(cleared[0], "capabilities") !== "") throw new CurrentAuthorityUnavailableError();
    } catch {
      // A prior PostgreSQL error may leave this cleanup query aborted (25P02).
      // Preserve the typed rollback-required boundary; never escape a grant or
      // a boolean denial when cleanup cannot be confirmed.
      throw new CurrentAuthorityUnavailableError();
    }
  }
}

export async function recheckCurrentAuthorityDiscovery(tx: Tx, grant: Readonly<AuthorityDiscoveryGrant>,
  submitted: AuthorityDiscoveryScope): Promise<boolean> {
  const bound = grant && typeof grant === "object" ? bindings.get(grant) : undefined, scope = normalizeAuthorityDiscoveryScope(submitted);
  if (!bound || bound.query.tx !== tx || !intact(bound.query) || !scope || scope.tenantId !== bound.scope.tenantId || scope.purpose !== bound.scope.purpose) return false;
  const current = await authorizeCurrentAuthorityDiscovery(tx, bound.identity, bound.scope);
  return current.ok && current.grant.principalId === grant.principalId && current.grant.authorityRevision === grant.authorityRevision && intact(bound.query);
}
