/**
 * Claiming a record and changing a number on the integrated foundation (design decision T2-009;
 * BL-002 A1, BL-004 A1–A3, G1). Signing in and out belongs to the foundation (Better Auth phone codes,
 * cookie sessions): it proves who holds a phone and grants nothing in a ward. A record becomes this
 * person's own account only through the explicit "this is me" step below, which writes person_auth_link
 * through seats_people_link_identity. Claiming never creates or upgrades a membership and never creates
 * consent.
 */
import { setTransactionContext, type Tx } from "@seats/db";
import { ok, refuse, wardToday, type Result } from "@seats/people";
import type { AuthorizedContext, Clock } from "@seats/shared";

/** The foundation session's identity. Always taken from the server-side session, never from a request body. */
export interface SessionIdentity {
  authUserId: string;
}

export const NOT_CLAIMABLE = "There is no record to claim for this number. Ask the person who added you.";
export const SIGN_IN_FIRST = "Sign in with your phone number first.";
export const SAME_NUMBER = "That is already your number.";

/** The identity's phone, when the foundation has verified it; otherwise null. */
export async function verifiedPhone(tx: Tx, identity: SessionIdentity): Promise<string | null> {
  const rows = await tx.query<{ phone_number: string }>(
    `SELECT phone_number FROM identity_user WHERE id = $1::uuid AND phone_number_verified AND phone_number IS NOT NULL`,
    [identity.authUserId],
  );
  return rows[0]?.phone_number ?? null;
}

/**
 * Links the identity to the person on one basis, in the transaction's ward. Returns the contact the
 * link proved, or null when any condition of design decision T2-009 item 2 fails (the function never says which).
 */
export async function linkIdentity(
  tx: Tx,
  identity: SessionIdentity,
  clock: Clock,
  input: { tenantId: string; personId: string; basis: "invitation" | "join-request" | "household-entered"; ref: string | null },
): Promise<string | null> {
  const today = await wardToday(tx, input.tenantId, clock.now());
  const rows = await tx.query<{ contact_id: string | null }>(
    `SELECT seats_people_link_identity($1::uuid, $2::uuid, $3, $4::uuid, $5::date, $6::timestamptz)::text AS contact_id`,
    [identity.authUserId, input.personId, input.basis, input.ref, today, clock.now().toISOString()],
  );
  return rows[0]?.contact_id ?? null;
}

/** Marks the proven number verified and the record claimed (same person, so history stays). */
export async function markClaimed(tx: Tx, clock: Clock, tenantId: string, personId: string, contactId: string): Promise<void> {
  await tx.query(`UPDATE contact_point SET state = 'verified', verified_at = $3::timestamptz WHERE tenant_id = $1::uuid AND contact_id = $2::uuid`, [
    tenantId,
    contactId,
    clock.now().toISOString(),
  ]);
  await tx.query(`UPDATE people_profile SET account_state = 'claimed', revision = revision + 1 WHERE tenant_id = $1::uuid AND person_id = $2::uuid`, [
    tenantId,
    personId,
  ]);
}

export interface ClaimableRecord {
  tenantId: string;
  personId: string;
}

/**
 * The records this signed-in phone may claim on basis (b), BL-002 A1: unclaimed adult records whose
 * number a current household member entered. Ids only. The age test here uses the UTC date; the claim
 * repeats it on the ward's local date.
 */
export async function claimableRecords(tx: Tx, identity: SessionIdentity, clock: Clock): Promise<ClaimableRecord[]> {
  const rows = await tx.query<{ tenant_id: string; person_id: string }>(
    `SELECT tenant_id::text, person_id::text FROM seats_people_claimable($1::uuid, $2::date) ORDER BY tenant_id, person_id`,
    [identity.authUserId, clock.now().toISOString().slice(0, 10)],
  );
  return rows.map((row) => ({ tenantId: row.tenant_id, personId: row.person_id }));
}

export interface Claimed {
  tenantId: string;
  personId: string;
  /** False when the person holds no membership in this ward: claiming never creates one. */
  member: boolean;
}

/**
 * BL-002 A1 under design decision T2-009: the signed-in person confirms "this is me" for a record a household
 * member made with their number. Every refusal is the same neutral answer.
 */
export async function claimRecord(tx: Tx, identity: SessionIdentity, clock: Clock, input: ClaimableRecord): Promise<Result<Claimed>> {
  await setTransactionContext(tx, { tenantId: input.tenantId, actorId: input.personId, capabilities: [] });
  const contactId = await linkIdentity(tx, identity, clock, { ...input, basis: "household-entered", ref: null });
  if (!contactId) return refuse("not_found", "claim", NOT_CLAIMABLE);
  await markClaimed(tx, clock, input.tenantId, input.personId, contactId);
  const membership = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM membership WHERE tenant_id = $1::uuid AND person_id = $2::uuid`, [
    input.tenantId,
    input.personId,
  ]);
  return ok({ tenantId: input.tenantId, personId: input.personId, member: (membership[0]?.n ?? 0) === 1 });
}

/**
 * BL-004 A1 under design decision T2-009 item 3. The member has already proven the new number with the
 * foundation on their own signed-in identity; this makes it their sign-in number here. The old number is
 * retired and no longer signs in. Consent does not carry: it is stored per number, so texts to the new
 * number wait for consent confirmed for it, and updates show in the app meanwhile. Other sessions get a
 * notice. Only the identity linked to this transaction's own person counts.
 */
export async function confirmNumberChange(
  tx: Tx,
  actor: AuthorizedContext,
  identity: SessionIdentity,
  clock: Clock,
): Promise<Result<{ phone: string }>> {
  const rows = await tx.query<{ phone: string | null }>(`SELECT seats_people_session_phone($1::uuid) AS phone`, [identity.authUserId]);
  const phone = rows[0]?.phone ?? null;
  if (!phone) return refuse("invalid", "number", SIGN_IN_FIRST);
  const current = await tx.query<{ value: string }>(
    `SELECT value FROM contact_point WHERE tenant_id = $1::uuid AND person_id = $2::uuid AND kind = 'phone' AND state = 'verified' AND sign_in`,
    [actor.tenantId, actor.actorId],
  );
  if (current.some((row) => row.value === phone)) return refuse("invalid", "number", SAME_NUMBER);
  const now = clock.now().toISOString();
  await tx.query(
    `UPDATE contact_point SET state = 'retired', retired_at = $3::timestamptz
     WHERE tenant_id = $1::uuid AND person_id = $2::uuid AND kind = 'phone' AND state = 'verified' AND sign_in`,
    [actor.tenantId, actor.actorId, now],
  );
  await tx.query(
    `UPDATE contact_point SET state = 'abandoned' WHERE tenant_id = $1::uuid AND person_id = $2::uuid AND kind = 'phone' AND state IN ('pending', 'unverified')`,
    [actor.tenantId, actor.actorId],
  );
  await tx.query(
    `INSERT INTO contact_point (tenant_id, contact_id, person_id, kind, value, state, sign_in, added_by, created_at, verified_at)
     VALUES ($1::uuid, gen_random_uuid(), $2::uuid, 'phone', $3, 'verified', true, $2::uuid, $4::timestamptz, $4::timestamptz)`,
    [actor.tenantId, actor.actorId, phone, now],
  );
  await tx.query(
    `INSERT INTO consent_event (tenant_id, event_id, person_id, phone, kind, recorded_by, recorded_at)
     VALUES ($1::uuid, gen_random_uuid(), $2::uuid, $3, 'number-changed', $2::uuid, $4::timestamptz)`,
    [actor.tenantId, actor.actorId, phone, now],
  );
  await tx.query(
    `INSERT INTO account_notice (tenant_id, notice_id, person_id, kind, created_at)
     VALUES ($1::uuid, gen_random_uuid(), $2::uuid, 'number-changed', $3::timestamptz)`,
    [actor.tenantId, actor.actorId, now],
  );
  return ok({ phone });
}

/** BL-004 G1. A personal link opened under another account shows nothing personal. */
export function personalLinkView(signedInAs: string | null, intendedFor: string): { established: boolean; name: null; address: null; phone: null; message: string } {
  if (signedInAs !== null && signedInAs === intendedFor) {
    return { established: true, name: null, address: null, phone: null, message: "Continue." };
  }
  return { established: false, name: null, address: null, phone: null, message: "Sign in or switch account to continue." };
}
