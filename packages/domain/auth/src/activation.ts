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
import { NEUTRAL_CODE_FAILURE, createSession, type Issued, type SignedIn } from "./sign-in.ts";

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
    `UPDATE contact_point SET state = 'abandoned' WHERE tenant_id = $1::uuid AND person_id = $2::uuid AND state IN ('pending', 'unverified') AND kind = 'phone'`,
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
  const found = (
    await tx.query<{ purpose: string; value: string; tenant_id: string; person_id: string; contact_id: string }>(
      `SELECT purpose, value, tenant_id::text, person_id::text, contact_id::text FROM seats_auth_verify($1::uuid, $2, $3::timestamptz)`,
      [input.challengeId, codeHash(input.challengeId, input.code), clock.now().toISOString()],
    )
  )[0];
  if (!found || found.purpose !== "sign-up") return refuse("invalid", "code", NEUTRAL_CODE_FAILURE);
  const opened = await openInvitation(tx, clock, input.token);
  if (!opened.ok || opened.value.subjectPersonId !== found.person_id || opened.value.tenantId !== found.tenant_id) {
    return refuse("not_found", "link", UNUSABLE_LINK);
  }
  await setTransactionContext(tx, { tenantId: found.tenant_id, actorId: found.person_id, capabilities: [] });
  const owner = await tx.query<{ person_id: string }>(`SELECT person_id::text FROM seats_auth_sign_in_owner('phone', $1)`, [found.value]);
  if (owner[0] && owner[0].person_id !== found.person_id) {
    return refuse("invalid", "number", "That number already signs in another account. Use a different number.");
  }
  if (!(await consumeInvitation(tx, clock, opened.value.invitationId))) return refuse("not_found", "link", UNUSABLE_LINK);
  const now = clock.now().toISOString();
  await tx.query(`UPDATE contact_point SET state = 'verified', verified_at = $3::timestamptz WHERE tenant_id = $1::uuid AND contact_id = $2::uuid`, [
    found.tenant_id,
    found.contact_id,
    now,
  ]);
  await tx.query(`UPDATE people_profile SET account_state = 'claimed', revision = revision + 1 WHERE tenant_id = $1::uuid AND person_id = $2::uuid`, [
    found.tenant_id,
    found.person_id,
  ]);
  const membership = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM membership WHERE tenant_id = $1::uuid AND person_id = $2::uuid`, [
    found.tenant_id,
    found.person_id,
  ]);
  if ((membership[0]?.n ?? 0) === 0) {
    await tx.query(`INSERT INTO membership (tenant_id, person_id, capabilities) VALUES ($1::uuid, $2::uuid, ARRAY['member']::text[])`, [
      found.tenant_id,
      found.person_id,
    ]);
  }
  const sessionToken = await createSession(tx, found.tenant_id, found.person_id, clock);
  return ok({ tenantId: found.tenant_id, personId: found.person_id, claimed: true, sessionToken });
}
