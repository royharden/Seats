/**
 * Activating an existing record from an invitation (BL-003 A1), on the integrated foundation (ruling
 * decisions.T2-009). The teen signs in with the foundation's phone code, then opens the guardian's link:
 * the account is the person row the guardian made, so history stays. No consent is created and the
 * guardian keeps no sign-in or private settings: once claimed, only the person manages them.
 */
import { setTransactionContext, type Tx } from "@seats/db";
import { UNUSABLE_LINK, consumeInvitation, loadProfile, ok, openInvitation, refuse, subjectAgeToday, type Result } from "@seats/people";
import type { Clock } from "@seats/shared";
import { NUMBER_TAKEN } from "./join.ts";
import { SIGN_IN_FIRST, linkIdentity, markClaimed, verifiedPhone, type Claimed, type SessionIdentity } from "./claim.ts";

export const TEEN_AGE_ONLY = "An account is for people 14 or older. Ask the person who invited you.";

/**
 * Activates the invited teen with the signed-in phone. A link revoked or used, a teen outside 14 to 17,
 * or a number that already signs in an account refuses, and nothing is claimed.
 */
export async function activate(tx: Tx, identity: SessionIdentity, clock: Clock, input: { token: string }): Promise<Result<Claimed>> {
  const opened = await openInvitation(tx, clock, input.token);
  if (!opened.ok || opened.value.purpose !== "teen-activation" || !opened.value.subjectPersonId) {
    return refuse("not_found", "link", UNUSABLE_LINK);
  }
  const { tenantId, subjectPersonId, invitationId } = opened.value;
  await setTransactionContext(tx, { tenantId, actorId: subjectPersonId, capabilities: [] });
  const subject = await loadProfile(tx, subjectPersonId);
  if (subject?.accountState !== "record") return refuse("not_found", "link", UNUSABLE_LINK);
  const { age } = await subjectAgeToday(tx, tenantId, clock, subjectPersonId);
  if (age === null || age < 14 || age > 17) return refuse("known_policy_denial", "age", TEEN_AGE_ONLY);
  const phone = await verifiedPhone(tx, identity);
  if (!phone) return refuse("invalid", "number", SIGN_IN_FIRST);
  const now = clock.now().toISOString();
  await tx.query("SAVEPOINT seats_activation");
  // Only an earlier unfinished attempt is set aside; numbers the guardian entered stay until a number is proven (review N2).
  await tx.query(`UPDATE contact_point SET state = 'abandoned' WHERE tenant_id = $1::uuid AND person_id = $2::uuid AND state = 'pending' AND kind = 'phone'`, [
    tenantId,
    subjectPersonId,
  ]);
  await tx.query(
    `INSERT INTO contact_point (tenant_id, contact_id, person_id, kind, value, state, sign_in, added_by, created_at)
     VALUES ($1::uuid, gen_random_uuid(), $2::uuid, 'phone', $3, 'pending', true, $2::uuid, $4::timestamptz)`,
    [tenantId, subjectPersonId, phone, now],
  );
  const contactId = await linkIdentity(tx, identity, clock, { tenantId, personId: subjectPersonId, basis: "invitation", ref: invitationId });
  if (!contactId) {
    await tx.query("ROLLBACK TO SAVEPOINT seats_activation");
    return refuse("invalid", "number", NUMBER_TAKEN);
  }
  await tx.query("RELEASE SAVEPOINT seats_activation");
  if (!(await consumeInvitation(tx, clock, invitationId))) throw new Error("an invitation just linked could not be consumed");
  // The proven number replaces any number the guardian entered for texts (review N2).
  await tx.query(`UPDATE contact_point SET state = 'abandoned' WHERE tenant_id = $1::uuid AND person_id = $2::uuid AND kind = 'phone' AND state = 'unverified'`, [
    tenantId,
    subjectPersonId,
  ]);
  await markClaimed(tx, clock, tenantId, subjectPersonId, contactId);
  // Membership comes from the consumed guardian invitation, never from signing in (decisions.T2-005, T2-009).
  const granted = await tx.query<{ granted: boolean }>(`SELECT seats_people_grant_membership($1::uuid, 'invitation', $2::uuid) AS granted`, [
    subjectPersonId,
    invitationId,
  ]);
  if (!granted[0]?.granted) throw new Error("membership basis was not accepted for a consumed invitation");
  return ok({ tenantId, personId: subjectPersonId, member: true });
}
