import { createHash } from "node:crypto";

/** Structural subset of the caller's @seats/db transaction. No new transaction,
 * role switch, row lock, membership grant or implicit directory query is made. */
export interface AudienceSelectionTx {
  query<T extends Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]>;
}
export interface ServerSelectionIdentity { readonly userId: string; readonly sessionId: string }
export type SelectionAuthorization = { ok: false } | { ok: true;
  actor: { actorId: string; tenantId: string }; grant: { authorityRevision: string } };
export type CurrentPurposeAuthorizer = (tx: AudienceSelectionTx, identity: ServerSelectionIdentity,
  scope: { tenantId: string; purpose: "create-event" }) => Promise<SelectionAuthorization>;
export type AudienceSelectionResult = { status: "denied" | "error" | "stale" }
  | { status: "ready"; value: { revision: string; people: readonly { personId: string; label: string }[] } };
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
/** Per-call engineering budget, not an event audience or ward membership limit. */
export const MAX_CANDIDATE_IDS_PER_RESOLUTION = 200;
export const audienceSelectionHeaders = Object.freeze({ "Cache-Control": "no-store" });

/** ROOT must inject EXACT canonical authorizeCurrentPurpose and authenticated
 * server session, never DTO identity/authority booleans or a fake fallback.
 * The canonical helper acquires seats_lock_current_authority BEFORE any reads
 * below. Every relevant writer must participate; this source proves no SQL/ACL
 * or isolation behavior. This returns explicit candidate IDs only, not a roster. */
export function createEventAudienceSelection(identity: ServerSelectionIdentity, authorizeCurrentPurpose: CurrentPurposeAuthorizer) {
  if (!identity || !UUID.test(identity.userId) || !UUID.test(identity.sessionId) || typeof authorizeCurrentPurpose !== "function") {
    throw new Error("Canonical selection dependencies required.");
  }
  const serverIdentity = Object.freeze({ userId: identity.userId.toLowerCase(), sessionId: identity.sessionId.toLowerCase() });
  return async function load(tx: AudienceSelectionTx, tenantId: string, requestedPersonIds: readonly string[]): Promise<AudienceSelectionResult> {
    if (!Array.isArray(requestedPersonIds) || requestedPersonIds.length > MAX_CANDIDATE_IDS_PER_RESOLUTION
      || !UUID.test(tenantId) || requestedPersonIds.some(id => typeof id !== "string" || !UUID.test(id))) return { status: "denied" };
    const tenant = tenantId.toLowerCase(), ids = requestedPersonIds.map(id => id.toLowerCase()).sort();
    if (new Set(ids).size !== ids.length) return { status: "denied" };
    const scope = Object.freeze({ tenantId: tenant, purpose: "create-event" as const });
    try {
      const first = await authorizeCurrentPurpose(tx, serverIdentity, scope);
      if (!first.ok || first.actor.tenantId !== tenant || !UUID.test(first.actor.actorId) || !first.grant.authorityRevision) return { status: "denied" };
      // Empty is genuinely empty. It must never become a SELECT-all fallback.
      const rows = ids.length === 0 ? [] : await tx.query<{
        tenant_id: string; person_id: string; given_name: string;
        membership_revision: string | null; profile_revision: number;
      }>(`SELECT m.tenant_id::text,m.person_id::text,p.given_name,
        to_jsonb(m)->>'revision' AS membership_revision,p.revision AS profile_revision
        FROM membership m JOIN people_profile p
          ON p.tenant_id=m.tenant_id AND p.person_id=m.person_id
        WHERE m.tenant_id=$1::uuid AND m.person_id=ANY($2::uuid[])
          AND m.tenant_id=NULLIF(current_setting('seats.tenant_id',true),'')::uuid
          AND 'member'=ANY(m.capabilities) AND p.account_state='claimed'
        ORDER BY m.person_id`, [tenant, ids]);
      if (rows.length !== ids.length || new Set(rows.map(row => row.person_id)).size !== ids.length
        || rows.some(row => row.tenant_id !== tenant || !ids.includes(row.person_id)
          || typeof row.given_name !== "string" || !row.given_name.trim()
          || typeof row.membership_revision !== "string" || !row.membership_revision.trim()
          || !Number.isSafeInteger(row.profile_revision) || row.profile_revision < 1)) return { status: "stale" };
      const final = await authorizeCurrentPurpose(tx, serverIdentity, scope);
      if (!final.ok || final.actor.tenantId !== tenant || final.actor.actorId !== first.actor.actorId
        || final.grant.authorityRevision !== first.grant.authorityRevision) return { status: "denied" };
      const ordered = [...rows].sort((a, b) => a.person_id.localeCompare(b.person_id));
      const revision = createHash("sha256").update(JSON.stringify({ tenantId: tenant,
        authority: first.grant.authorityRevision, rows: ordered.map(row => [row.person_id, row.membership_revision, row.profile_revision, row.given_name]) })).digest("hex");
      return { status: "ready", value: { revision, people: Object.freeze(ordered.map(row => Object.freeze({ personId: row.person_id, label: row.given_name }))) } };
    } catch { return { status: "error" }; }
  };
}
