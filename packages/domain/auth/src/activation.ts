/**
 * Activating an existing record from an invitation (BL-003 A1). The person proves a number with a
 * code; the account is the person row the guardian made, so history stays. No consent is created and
 * the guardian keeps no sign-in or private settings: once claimed, only the person manages them.
 */
import { randomUUID } from "node:crypto";
import { setTransactionContext, type Tx } from "@seats/db";
import { UNUSABLE_LINK, consumeInvitation, loadProfile, ok, openInvitation, refuse, subjectAgeToday, type Result } from "@seats/people";
import type { Clock } from "@seats/shared";
import { CODE_LIMIT, CODE_TTL, CODE_WINDOW, codeHash, newCode } from "./verify.ts";
import { NEUTRAL_CODE_FAILURE, createSession, verifyCode, type Issued, type SignedIn } from "./sign-in.ts";
import { stillPending } from "./join.ts";

export const TEEN_AGE_ONLY = "An account is for people 14 or older. Ask the person who invited you.";

/** Starts activation: checks the link, then sends a code to the number the person chose. */
export async function startActivation(tx: Tx, clock: Clock, input: { token: string; phone: string }): Promise<Result<Issued>> {
  const opened = await openInvitation(tx, clock, input.token);
  if (!opened.ok || opened.value.purpose !== "teen-activation" || !opened.value.subjectPersonId) {
    return refuse("not_found", "link", UNUSABLE_LINK);
  }
  const { tenantId, subjectPersonId } = opened.value;
  await setTransactionContext(tx, { tenantId, actorId: subjectPersonId, capabilities: [] });
  const subject = await loadProfile(tx, subjectPersonId);
  if (subject?.accountState !== "record") return refuse("not_found", "link", UNUSABLE_LINK);
  const { age } = await subjectAgeToday(tx, tenantId, clock, subjectPersonId);
  if (age === null || age < 14 || age > 17) return refuse("known_policy_denial", "age", TEEN_AGE_ONLY);
  const now = clock.now().toISOString();
  await tx.query(
    // Only an earlier unfinished attempt is set aside; numbers the guardian entered stay until a code is proven (review N2).
    `UPDATE contact_point SET state = 'abandoned' WHERE tenant_id = $1::uuid AND person_id = $2::uuid AND state = 'pending' AND kind = 'phone'`,
    [tenantId, subjectPersonId],
  );
  const contactId = randomUUID();
  await tx.query(
    `INSERT INTO contact_point (tenant_id, contact_id, person_id, kind, value, state, sign_in, added_by, created_at)
     VALUES ($1::uuid, $2::uuid, $3::uuid, 'phone', $4, 'pending', true, $3::uuid, $5::timestamptz)`,
    [tenantId, contactId, subjectPersonId, input.phone, now],
  );
  const challengeId = randomUUID();
  const code = newCode();
  const rows = await tx.query<{ deliver: boolean }>(
    `SELECT seats_auth_issue_bound($1::uuid, 'sign-up', 'phone', $2, $3::uuid, $4::uuid, $5::uuid, $6, $7::timestamptz, $8::interval, $9, $10::interval) AS deliver`,
    [challengeId, input.phone, tenantId, subjectPersonId, contactId, codeHash(challengeId, code), now, CODE_TTL, CODE_LIMIT, CODE_WINDOW],
  );
  return ok({
    challengeId,
    message: "Enter the code we sent.",
    delivery: rows[0]?.deliver ? { purpose: "sign-up", kind: "phone", to: input.phone, code } : null,
  });
}

/** Completes activation with the code. A link revoked meanwhile, or a number that already signs in someone else, refuses. */
export async function completeActivation(
  tx: Tx,
  clock: Clock,
  input: { token: string; challengeId: string; code: string },
): Promise<Result<SignedIn>> {
  const found = await verifyCode(tx, clock, input.challengeId, input.code);
  if (!found || found.purpose !== "sign-up") return refuse("invalid", "code", NEUTRAL_CODE_FAILURE);
  const opened = await openInvitation(tx, clock, input.token);
  if (!opened.ok || opened.value.subjectPersonId !== found.person_id || opened.value.tenantId !== found.tenant_id) {
    return refuse("not_found", "link", UNUSABLE_LINK);
  }
  await setTransactionContext(tx, { tenantId: found.tenant_id, actorId: found.person_id, capabilities: [] });
  if (found.value_taken) {
    return refuse("invalid", "number", "That number already signs in another account. Use a different number.");
  }
  if (!(await stillPending(tx, found))) return refuse("invalid", "code", NEUTRAL_CODE_FAILURE);
  const { age } = await subjectAgeToday(tx, found.tenant_id, clock, found.person_id);
  if (age === null || age < 14 || age > 17) return refuse("known_policy_denial", "age", TEEN_AGE_ONLY);
  if (!(await consumeInvitation(tx, clock, opened.value.invitationId))) return refuse("not_found", "link", UNUSABLE_LINK);
  const now = clock.now().toISOString();
  // The proven number replaces any number the guardian entered for texts (review N2).
  await tx.query(
    `UPDATE contact_point SET state = 'abandoned' WHERE tenant_id = $1::uuid AND person_id = $2::uuid AND kind = 'phone' AND state = 'unverified'`,
    [found.tenant_id, found.person_id],
  );
  await tx.query(`UPDATE contact_point SET state = 'verified', verified_at = $3::timestamptz WHERE tenant_id = $1::uuid AND contact_id = $2::uuid`, [
    found.tenant_id,
    found.contact_id,
    now,
  ]);
  await tx.query(`UPDATE people_profile SET account_state = 'claimed', revision = revision + 1 WHERE tenant_id = $1::uuid AND person_id = $2::uuid`, [
    found.tenant_id,
    found.person_id,
  ]);
  // Membership comes from the consumed guardian invitation, never from the code (decisions.T2-005).
  const granted = await tx.query<{ granted: boolean }>(`SELECT seats_people_grant_membership($1::uuid, 'invitation', $2::uuid) AS granted`, [
    found.person_id,
    opened.value.invitationId,
  ]);
  if (!granted[0]?.granted) throw new Error("membership basis was not accepted for a consumed invitation");
  const sessionToken = await createSession(tx, input.challengeId, clock);
  return ok({ tenantId: found.tenant_id, personId: found.person_id, claimed: true, sessionToken });
}
