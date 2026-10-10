/**
 * Sign-in, claim and number change (BL-004 A1–A4, BL-002 A1, BL-003 A1; BL-001 neutrality).
 * A phone or email is a way in, separate from the person. Every unauthenticated reply is neutral.
 * Code delivery is returned to the caller and sent only after the transaction commits.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { setTransactionContext, tokenHash, type Tx } from "@seats/db";
import { ageOn, loadProfile, ok, refuse, wardToday, type Result } from "@seats/people";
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

/**
 * BL-004 A3. The reply and the returned handle look the same for an account, a record or nobody.
 * The record-claim age test uses the UTC date here (no tenant is known yet); verifySignIn repeats it
 * on the ward's local date before anything is claimed.
 */
export async function requestSignInCode(tx: Tx, clock: Clock, input: { kind: "phone" | "email"; value: string }): Promise<Issued> {
  const challengeId = randomUUID();
  const code = newCode();
  const rows = await tx.query<{ deliver: boolean }>(
    `SELECT seats_auth_issue_sign_in($1::uuid, $2, $3, $4, $5::timestamptz, $6::interval, $7, $8::interval, $9::date) AS deliver`,
    [
      challengeId,
      input.kind,
      input.value,
      codeHash(challengeId, code),
      clock.now().toISOString(),
      CODE_TTL,
      CODE_LIMIT,
      CODE_WINDOW,
      clock.now().toISOString().slice(0, 10),
    ],
  );
  const deliver = rows[0]?.deliver === true;
  return {
    challengeId,
    message: NEUTRAL_SIGN_IN,
    delivery: deliver ? { purpose: "sign-in", kind: input.kind, to: input.value, code } : null,
  };
}

export interface Verified extends Record<string, unknown> {
  purpose: "sign-in" | "sign-up" | "number-change";
  kind: "phone" | "email";
  value: string;
  tenant_id: string;
  person_id: string;
  contact_id: string | null;
  /** The person this value already signs in, if any; known only after proving control of it. */
  value_owner: string | null;
}

export async function verifyCode(tx: Tx, clock: Clock, challengeId: string, code: string): Promise<Verified | null> {
  const rows = await tx.query<Verified>(
    `SELECT purpose, kind, value, tenant_id::text, person_id::text, contact_id::text, value_owner::text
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

/**
 * Opens a session for the person a just-verified challenge proved, through seats_auth_open_session:
 * only when that person already holds a membership. Returns null otherwise (never creates one).
 */
export async function createSession(tx: Tx, challengeId: string, clock: Clock): Promise<string | null> {
  const token = randomBytes(32).toString("base64url");
  const now = clock.now();
  const expires = new Date(now.getTime() + SESSION_DAYS * 86_400_000).toISOString();
  const rows = await tx.query<{ opened: boolean }>(
    `SELECT seats_auth_open_session($1::uuid, $2, $3::timestamptz, $4::timestamptz) AS opened`,
    [challengeId, tokenHash(token), expires, now.toISOString()],
  );
  return rows[0]?.opened ? token : null;
}

export interface SignedIn {
  tenantId: string;
  personId: string;
  /** True when this code turned another adult's record into this person's own account. */
  claimed: boolean;
  /** Null when the person holds no membership (sign-in never creates one; decisions.T2-005). */
  sessionToken: string | null;
}

/**
 * INT2 ruling decisions.T2-005, checked again on the ward's local date at the moment of the claim:
 * an adult record (birth date present, 18 or older), unclaimed, with this number entered by someone
 * now in the record's household.
 */
async function claimStillAllowed(tx: Tx, found: Verified, clock: Clock): Promise<boolean> {
  const today = await wardToday(tx, found.tenant_id, clock.now());
  const profile = await loadProfile(tx, found.person_id);
  if (profile?.accountState !== "record" || !profile.birthDate || ageOn(profile.birthDate, today) < 18) return false;
  const rows = await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM contact_point c
     JOIN household_member subject_home ON subject_home.tenant_id = c.tenant_id AND subject_home.person_id = c.person_id AND subject_home.left_on IS NULL
     JOIN household_member adder_home ON adder_home.tenant_id = c.tenant_id AND adder_home.household_id = subject_home.household_id
       AND adder_home.person_id = c.added_by AND adder_home.left_on IS NULL AND adder_home.person_id <> c.person_id
     WHERE c.tenant_id = $1::uuid AND c.contact_id = $2::uuid AND c.state = 'unverified' AND c.sign_in`,
    [found.tenant_id, found.contact_id],
  );
  return (rows[0]?.n ?? 0) === 1;
}

/**
 * Checks a sign-in code. A verified owner signs in. An adult record that a household member entered
 * with this number becomes that person's own account (BL-002 A1, decisions.T2-005): the same person,
 * so history stays and nothing is duplicated. Signing in never creates or upgrades a membership and
 * never creates consent; a claimed person without a membership gets no session.
 */
export async function verifySignIn(tx: Tx, clock: Clock, input: { challengeId: string; code: string }): Promise<Result<SignedIn>> {
  const found = await verifyCode(tx, clock, input.challengeId, input.code);
  if (!found || found.purpose !== "sign-in") return refuse("invalid", "code", NEUTRAL_CODE_FAILURE);
  const capabilities = await capabilitiesOf(tx, found.tenant_id, found.person_id);
  await setTransactionContext(tx, { tenantId: found.tenant_id, actorId: found.person_id, capabilities: capabilities ?? [] });
  const contact = await tx.query<{ state: string }>(
    `SELECT state FROM contact_point WHERE tenant_id = $1::uuid AND contact_id = $2::uuid FOR UPDATE`,
    [found.tenant_id, found.contact_id],
  );
  let claimed = false;
  if (contact[0]?.state === "unverified") {
    if (!(await claimStillAllowed(tx, found, clock))) return refuse("invalid", "code", NEUTRAL_CODE_FAILURE);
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
    claimed = true;
  } else if (contact[0]?.state !== "verified") {
    return refuse("invalid", "code", NEUTRAL_CODE_FAILURE);
  }
  const sessionToken = await createSession(tx, input.challengeId, clock);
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
  const found = await verifyCode(tx, clock, input.challengeId, input.code);
  if (!found || found.purpose !== "number-change" || found.person_id !== actor.actorId || found.tenant_id !== actor.tenantId) {
    return refuse("invalid", "code", NEUTRAL_CODE_FAILURE);
  }
  const now = clock.now().toISOString();
  const owner = found.value_owner;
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
