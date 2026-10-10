/**
 * Sign-in, claim and number change (BL-004 A1–A4, BL-002 A1, BL-003 A1; BL-001 neutrality).
 * A phone or email is a way in, separate from the person. Every unauthenticated reply is neutral.
 * Code delivery is returned to the caller and sent only after the transaction commits.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { setTransactionContext, tokenHash, type Tx } from "@seats/db";
import { ok, refuse, type Result } from "@seats/people";
import type { AuthorizedContext, Clock } from "@seats/shared";
import { CODE_LIMIT, CODE_TTL, CODE_WINDOW, codeHash, newCode, type CodeDelivery } from "./verify.ts";

export const NEUTRAL_SIGN_IN = "If this can sign in, a code is on its way.";
export const NEUTRAL_CODE_FAILURE = "That code did not work. Ask for a new one.";
export const SHARED_NUMBER =
  "This number already signs in another account. Texts to it will name you. Sign in with your email instead.";
const SESSION_DAYS = 30;

export interface Issued {
  /** Opaque; returned whether or not anything was sent. */
  challengeId: string;
  message: string;
  /** Internal only: send after commit, never return to the caller. */
  delivery: CodeDelivery | null;
}

/** BL-004 A3. The reply and the returned handle look the same for an account, a record or nobody. */
export async function requestSignInCode(tx: Tx, clock: Clock, input: { kind: "phone" | "email"; value: string }): Promise<Issued> {
  const challengeId = randomUUID();
  const code = newCode();
  const rows = await tx.query<{ deliver: boolean }>(
    `SELECT seats_auth_issue_sign_in($1::uuid, $2, $3, $4, $5::timestamptz, $6::interval, $7, $8::interval) AS deliver`,
    [challengeId, input.kind, input.value, codeHash(challengeId, code), clock.now().toISOString(), CODE_TTL, CODE_LIMIT, CODE_WINDOW],
  );
  const deliver = rows[0]?.deliver === true;
  return {
    challengeId,
    message: NEUTRAL_SIGN_IN,
    delivery: deliver ? { purpose: "sign-in", kind: input.kind, to: input.value, code } : null,
  };
}

interface Verified extends Record<string, unknown> {
  purpose: "sign-in" | "sign-up" | "number-change";
  kind: "phone" | "email";
  value: string;
  tenant_id: string;
  person_id: string;
  contact_id: string | null;
}

async function verify(tx: Tx, clock: Clock, challengeId: string, code: string): Promise<Verified | null> {
  const rows = await tx.query<Verified>(
    `SELECT purpose, kind, value, tenant_id::text, person_id::text, contact_id::text
     FROM seats_auth_verify($1::uuid, $2, $3::timestamptz)`,
    [challengeId, codeHash(challengeId, code), clock.now().toISOString()],
  );
  return rows[0] ?? null;
}

async function capabilitiesOf(tx: Tx, tenantId: string, personId: string): Promise<string[] | null> {
  const rows = await tx.query<{ capabilities: string[] }>(
    `SELECT capabilities FROM membership WHERE tenant_id = $1::uuid AND person_id = $2::uuid`,
    [tenantId, personId],
  );
  return rows[0]?.capabilities ?? null;
}

export async function createSession(tx: Tx, tenantId: string, personId: string, clock: Clock): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  const expires = new Date(clock.now().getTime() + SESSION_DAYS * 86_400_000).toISOString();
  await tx.query(
    `INSERT INTO auth_session (session_id, person_id, tenant_id, token_hash, expires_at)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::timestamptz)`,
    [randomUUID(), personId, tenantId, tokenHash(token), expires],
  );
  return token;
}

export interface SignedIn {
  tenantId: string;
  personId: string;
  /** True when this code turned another adult's record into this person's own account. */
  claimed: boolean;
  /** Null when the person has no membership yet (an applicant waits; BL-006 A3). */
  sessionToken: string | null;
}

/**
 * Checks a sign-in code. A verified owner signs in. A single unclaimed record entered with this value
 * becomes the person's own account: the same person, so history stays and nothing is duplicated
 * (BL-002 A1, BL-003 A1). No consent is created by signing in.
 */
export async function verifySignIn(tx: Tx, clock: Clock, input: { challengeId: string; code: string }): Promise<Result<SignedIn>> {
  const found = await verify(tx, clock, input.challengeId, input.code);
  if (!found || found.purpose !== "sign-in") return refuse("invalid", "code", NEUTRAL_CODE_FAILURE);
  let capabilities = await capabilitiesOf(tx, found.tenant_id, found.person_id);
  await setTransactionContext(tx, { tenantId: found.tenant_id, actorId: found.person_id, capabilities: capabilities ?? [] });
  const contact = await tx.query<{ state: string }>(
    `SELECT state FROM contact_point WHERE tenant_id = $1::uuid AND contact_id = $2::uuid FOR UPDATE`,
    [found.tenant_id, found.contact_id],
  );
  let claimed = false;
  if (contact[0]?.state === "unverified") {
    const now = clock.now().toISOString();
    await tx.query(
      `UPDATE contact_point SET state = 'verified', verified_at = $3::timestamptz
       WHERE tenant_id = $1::uuid AND contact_id = $2::uuid`,
      [found.tenant_id, found.contact_id, now],
    );
    await tx.query(
      `UPDATE people_profile SET account_state = 'claimed', revision = revision + 1
       WHERE tenant_id = $1::uuid AND person_id = $2::uuid`,
      [found.tenant_id, found.person_id],
    );
    if (capabilities === null) {
      capabilities = ["member"];
      await tx.query(`INSERT INTO membership (tenant_id, person_id, capabilities) VALUES ($1::uuid, $2::uuid, $3::text[])`, [
        found.tenant_id,
        found.person_id,
        capabilities,
      ]);
    }
    claimed = true;
  } else if (contact[0]?.state !== "verified") {
    return refuse("invalid", "code", NEUTRAL_CODE_FAILURE);
  }
  const sessionToken = capabilities === null ? null : await createSession(tx, found.tenant_id, found.person_id, clock);
  return ok({ tenantId: found.tenant_id, personId: found.person_id, claimed, sessionToken });
}

/** BL-004 A1/A2. Starts a change: the old number stays in use until the new one is verified. */
export async function beginNumberChange(
  tx: Tx,
  actor: AuthorizedContext,
  clock: Clock,
  input: { phone: string },
): Promise<Result<Issued>> {
  const now = clock.now().toISOString();
  await tx.query(
    `UPDATE contact_point SET state = 'abandoned'
     WHERE tenant_id = $1::uuid AND person_id = $2::uuid AND kind = 'phone' AND state = 'pending'`,
    [actor.tenantId, actor.actorId],
  );
  const contactId = randomUUID();
  await tx.query(
    `INSERT INTO contact_point (tenant_id, contact_id, person_id, kind, value, state, sign_in, added_by, created_at)
     VALUES ($1::uuid, $2::uuid, $3::uuid, 'phone', $4, 'pending', true, $3::uuid, $5::timestamptz)`,
    [actor.tenantId, contactId, actor.actorId, input.phone, now],
  );
  const challengeId = randomUUID();
  const code = newCode();
  const rows = await tx.query<{ deliver: boolean }>(
    `SELECT seats_auth_issue_bound($1::uuid, 'number-change', 'phone', $2, $3::uuid, $4::uuid, $5::uuid, $6,
       $7::timestamptz, $8::interval, $9, $10::interval) AS deliver`,
    [challengeId, input.phone, actor.tenantId, actor.actorId, contactId, codeHash(challengeId, code), now, CODE_TTL, CODE_LIMIT, CODE_WINDOW],
  );
  return ok({
    challengeId,
    message: "Enter the code we sent to the new number.",
    delivery: rows[0]?.deliver ? { purpose: "number-change", kind: "phone", to: input.phone, code } : null,
  });
}

/** BL-004 A2. Leaving without the code: the new number is set aside, the old one stays. */
export async function abandonNumberChange(tx: Tx, actor: AuthorizedContext): Promise<void> {
  await tx.query(
    `UPDATE contact_point SET state = 'abandoned'
     WHERE tenant_id = $1::uuid AND person_id = $2::uuid AND kind = 'phone' AND state = 'pending'`,
    [actor.tenantId, actor.actorId],
  );
}

/**
 * BL-004 A1/A4. On a verified code the old sign-in number is retired and no longer signs in.
 * Consent does not carry: it is stored per number, so texts to the new number wait for consent
 * confirmed for it, and updates show in the app meanwhile. Her other sessions get a notice.
 * If the number already signs in someone else (a shared phone), it is kept as a texting number only.
 */
export async function confirmNumberChange(
  tx: Tx,
  actor: AuthorizedContext,
  clock: Clock,
  input: { challengeId: string; code: string },
): Promise<Result<{ signIn: boolean }>> {
  const found = await verify(tx, clock, input.challengeId, input.code);
  if (!found || found.purpose !== "number-change" || found.person_id !== actor.actorId || found.tenant_id !== actor.tenantId) {
    return refuse("invalid", "code", NEUTRAL_CODE_FAILURE);
  }
  const now = clock.now().toISOString();
  const taken = await tx.query<{ owner: string }>(`SELECT person_id::text AS owner FROM seats_auth_sign_in_owner($1, $2)`, [
    found.kind,
    found.value,
  ]);
  const owner = taken[0]?.owner ?? null;
  if (owner !== null && owner !== actor.actorId) {
    await tx.query(
      `UPDATE contact_point SET state = 'verified', sign_in = false, verified_at = $3::timestamptz
       WHERE tenant_id = $1::uuid AND contact_id = $2::uuid`,
      [actor.tenantId, found.contact_id, now],
    );
    return ok({ signIn: false });
  }
  await tx.query(
    `UPDATE contact_point SET state = 'retired', retired_at = $3::timestamptz
     WHERE tenant_id = $1::uuid AND person_id = $2::uuid AND kind = 'phone' AND state = 'verified' AND sign_in`,
    [actor.tenantId, actor.actorId, now],
  );
  await tx.query(
    `UPDATE contact_point SET state = 'verified', verified_at = $3::timestamptz
     WHERE tenant_id = $1::uuid AND contact_id = $2::uuid`,
    [actor.tenantId, found.contact_id, now],
  );
  await tx.query(
    `INSERT INTO consent_event (tenant_id, event_id, person_id, phone, kind, recorded_by, recorded_at)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 'number-changed', $3::uuid, $5::timestamptz)`,
    [actor.tenantId, randomUUID(), actor.actorId, found.value, now],
  );
  await tx.query(
    `INSERT INTO account_notice (tenant_id, notice_id, person_id, kind, created_at)
     VALUES ($1::uuid, $2::uuid, $3::uuid, 'number-changed', $4::timestamptz)`,
    [actor.tenantId, randomUUID(), actor.actorId, now],
  );
  return ok({ signIn: true });
}

/** BL-004 G1. A personal link opened under another account shows nothing personal. */
export function personalLinkView(signedInAs: string | null, intendedFor: string): { established: boolean; name: null; address: null; phone: null; message: string } {
  if (signedInAs !== null && signedInAs === intendedFor) {
    return { established: true, name: null, address: null, phone: null, message: "Continue." };
  }
  return { established: false, name: null, address: null, phone: null, message: "Sign in or switch account to continue." };
}
