/**
 * Joining a community on the integrated foundation (BL-006 A1–A4, G1; BL-007 A1–A4; BL-006 A3 join code;
 * design decision T2-009). The person first signs in with the foundation's phone code, which proves
 * the number and grants nothing. They then open an invitation (membership or a clerk-prepared entry) or
 * return to an approved join-code request, and accept membership with the roles they chose. The record is
 * linked to their identity only through seats_people_link_identity. Membership, role choice and text
 * consent stay three separate facts: this module creates no consent. Every unusable link gets the same
 * neutral answer, and a refused join leaves no record, entry, contact or link behind.
 */
import { setTransactionContext, type Tx } from "@seats/db";
import {
  UNUSABLE_LINK,
  ageOn,
  assertIsoDate,
  beginMembership,
  consumeInvitation,
  insertPerson,
  loadProfile,
  ok,
  openInvitation,
  refuse,
  saveLanguages,
  tokenDigest,
  wardToday,
  type Result,
  type Roles,
} from "@seats/people";
import type { Clock } from "@seats/shared";
import { SIGN_IN_FIRST, linkIdentity, markClaimed, verifiedPhone, type Claimed, type SessionIdentity } from "./claim.ts";

export const ADULTS_ONLY = "This invitation is for adults. A parent or guardian adds anyone under 18.";
export const NUMBER_TAKEN = "That number already signs in an account. Sign in with it instead, or use a different number.";
export const OTHER_NUMBER = "Sign in with the number you gave when you asked to join.";

/** Runs fn inside a savepoint; a refusal rolls back every write fn made, so only the refusal remains. */
async function allOrNothing<T>(tx: Tx, fn: () => Promise<Result<T>>): Promise<Result<T>> {
  await tx.query("SAVEPOINT seats_join");
  const result = await fn();
  await tx.query(result.ok ? "RELEASE SAVEPOINT seats_join" : "ROLLBACK TO SAVEPOINT seats_join");
  return result;
}

/** A pending number on the subject's record: the signed-in phone, which the link step then proves. */
async function pendingNumber(tx: Tx, clock: Clock, tenantId: string, personId: string, phone: string): Promise<void> {
  await tx.query(`UPDATE contact_point SET state = 'abandoned' WHERE tenant_id = $1::uuid AND person_id = $2::uuid AND kind = 'phone' AND state = 'pending'`, [
    tenantId,
    personId,
  ]);
  await tx.query(
    `INSERT INTO contact_point (tenant_id, contact_id, person_id, kind, value, state, sign_in, added_by, created_at)
     VALUES ($1::uuid, gen_random_uuid(), $2::uuid, 'phone', $3, 'pending', true, $2::uuid, $4::timestamptz)`,
    [tenantId, personId, phone, clock.now().toISOString()],
  );
}

// ---------------------------------------------------------------------------------------------
// From an invitation (BL-006 A1/A2/A4, G1) or a prepared entry (BL-007 A2/A4)

/**
 * Joins from a link with the signed-in phone. A membership invitation makes the person's record and an
 * entry from the details they type; a prepared entry uses the record the clerk made. Adults only: an
 * invitation never creates an adult membership for a minor (BL-006 conditions). When the phone already
 * signs in an account that may be the same person (a prepared entry for an existing member, BL-007 A4),
 * a link candidate is recorded for both sides and the entry stays pending: nobody is merged.
 */
export async function joinFromInvitation(
  tx: Tx,
  identity: SessionIdentity,
  clock: Clock,
  input: { token: string; roles: Roles; givenName?: string; birthDate?: string; messageLanguage?: string; expectedTenantId?: string },
): Promise<Result<Claimed>> {
  const opened = await openInvitation(tx, clock, input.token);
  if (!opened.ok || (opened.value.purpose !== "membership" && opened.value.purpose !== "prepared-entry")) return refuse("not_found", "link", UNUSABLE_LINK);
  // BL-006 G1: a link for another community, opened from this community's page, is just as unusable.
  if (input.expectedTenantId && input.expectedTenantId !== opened.value.tenantId) return refuse("not_found", "link", UNUSABLE_LINK);
  if (!input.roles.rider && !input.roles.driver) return refuse("invalid", "roles", "Choose rider, driver or both.");
  const { tenantId, invitationId, inviterId, purpose } = opened.value;
  await setTransactionContext(tx, { tenantId, actorId: inviterId, capabilities: [] });
  const today = await wardToday(tx, tenantId, clock.now());
  const phone = await verifiedPhone(tx, identity);
  if (!phone) return refuse("invalid", "number", SIGN_IN_FIRST);
  let subjectId = opened.value.subjectPersonId;
  if (purpose === "membership") {
    if (!input.givenName?.trim() || !input.birthDate) return refuse("invalid", "details", "Enter your first name and birth date.");
    assertIsoDate(input.birthDate);
    if (ageOn(input.birthDate, today) < 18) return refuse("known_policy_denial", "adult", ADULTS_ONLY);
  }
  const joined = await allOrNothing(tx, async (): Promise<Result<Claimed>> => {
    let entryId: string | null = null;
    if (purpose === "membership") {
      subjectId = await insertPerson(tx, tenantId, inviterId, clock, {
        givenName: input.givenName?.trim() ?? "",
        birthDate: input.birthDate ?? null,
        sex: "unspecified",
        carSeatNeed: "unknown",
        accountState: "record",
      });
      const entry = await tx.query<{ entry_id: string }>(
        `INSERT INTO enrollment_entry (tenant_id, entry_id, subject_person_id, preparer_id, kind, state, invitation_id, created_at)
         VALUES ($1::uuid, gen_random_uuid(), $2::uuid, $3::uuid, 'with-phone', 'pending', $4::uuid, $5::timestamptz) RETURNING entry_id::text`,
        [tenantId, subjectId, inviterId, invitationId, clock.now().toISOString()],
      );
      entryId = entry[0]?.entry_id ?? null;
    } else {
      const pending = await tx.query<{ entry_id: string; subject_person_id: string }>(
        `SELECT entry_id::text, subject_person_id::text FROM enrollment_entry WHERE tenant_id = $1::uuid AND invitation_id = $2::uuid AND state = 'pending'`,
        [tenantId, invitationId],
      );
      entryId = pending[0]?.entry_id ?? null;
      subjectId = pending[0]?.subject_person_id ?? subjectId;
    }
    if (!subjectId || !entryId) return refuse("not_found", "link", UNUSABLE_LINK);
    await setTransactionContext(tx, { tenantId, actorId: subjectId, capabilities: [] });
    const subject = await loadProfile(tx, subjectId);
    if (subject?.accountState !== "record") return refuse("not_found", "link", UNUSABLE_LINK);
    // Review N5: an undated record is not taken for an adult.
    if (!subject.birthDate || ageOn(subject.birthDate, today) < 18) return refuse("known_policy_denial", "adult", ADULTS_ONLY);
    await pendingNumber(tx, clock, tenantId, subjectId, phone);
    const contactId = await linkIdentity(tx, identity, clock, { tenantId, personId: subjectId, basis: "invitation", ref: invitationId });
    if (!contactId) return refuse("invalid", "number", NUMBER_TAKEN);
    if (!(await consumeInvitation(tx, clock, invitationId))) return refuse("not_found", "link", UNUSABLE_LINK);
    await markClaimed(tx, clock, tenantId, subjectId, contactId);
    await tx.query(`UPDATE enrollment_entry SET state = 'accepted', decided_at = $3::timestamptz WHERE tenant_id = $1::uuid AND entry_id = $2::uuid`, [
      tenantId,
      entryId,
      clock.now().toISOString(),
    ]);
    const member = await beginMembership(tx, tenantId, subjectId, clock, input.roles, { basis: "invitation", invitationId });
    if (!member.ok) return member;
    if (input.messageLanguage !== undefined) {
      const self = { tenantId, actorId: subjectId, capabilities: ["member"] };
      const saved = await saveLanguages(tx, self, clock, subjectId, { messageLanguage: input.messageLanguage, spoken: [] });
      if (!saved.ok) return saved;
    }
    return ok({ tenantId, personId: subjectId, member: true });
  });
  if (!joined.ok && joined.message === NUMBER_TAKEN && purpose === "prepared-entry" && subjectId) {
    // BL-007 A4, recorded after the rollback so the candidate stays: the database names nobody here.
    await setTransactionContext(tx, { tenantId, actorId: subjectId, capabilities: [] });
    await tx.query(`SELECT seats_people_note_number_owner($1::uuid, $2::uuid, $3::timestamptz)`, [identity.authUserId, subjectId, clock.now().toISOString()]);
  }
  return joined;
}

// ---------------------------------------------------------------------------------------------
// From an approved join-code request (BL-006 A3, G4)

interface JoinRow extends Record<string, unknown> {
  tenant_id: string;
  request_id: string;
  state: string;
}

async function approvedRequest(tx: Tx, statusToken: string): Promise<JoinRow | null> {
  const rows = await tx.query<JoinRow>(`SELECT tenant_id::text, request_id::text, state FROM seats_people_join_status($1)`, [tokenDigest(statusToken)]);
  const row = rows[0];
  return row && row.state === "approved" ? row : null;
}

/** The signed-in identity's own newest open request, found by its verified number (migration 0041). */
async function ownOpenRequest(tx: Tx, identity: SessionIdentity): Promise<JoinRow | null> {
  const rows = await tx.query<JoinRow>(`SELECT tenant_id::text, request_id::text, state FROM seats_people_own_join($1::uuid)`, [identity.authUserId]);
  const row = rows[0];
  return row && (row.state === "waiting" || row.state === "approved") ? row : null;
}

/**
 * An applicant who lost the page (and with it the status token) signs in again with the number on
 * their request and asks where it stands. Answers "none" when this identity has no waiting or
 * approved request under its verified number; says nothing else about any request.
 */
export async function ownJoinRequest(tx: Tx, identity: SessionIdentity): Promise<{ state: "waiting" | "approved" | "none"; message: string }> {
  const row = await ownOpenRequest(tx, identity);
  if (!row) return { state: "none", message: "No join request is waiting for this number." };
  return row.state === "approved"
    ? { state: "approved", message: "Approved. Sign in with the number you gave to finish joining." }
    : { state: "waiting", message: "Waiting for approval" };
}

/**
 * After a super-leader approved, the applicant signs in with the number they gave and accepts
 * membership with their chosen roles. No consent is created. Without a status token the request is
 * the signed-in identity's own approved one; either way the verified number must be the request's.
 */
export async function joinFromApprovedRequest(
  tx: Tx,
  identity: SessionIdentity,
  clock: Clock,
  input: { statusToken?: string; roles: Roles },
): Promise<Result<Claimed>> {
  const found = input.statusToken === undefined ? await ownOpenRequest(tx, identity) : await approvedRequest(tx, input.statusToken);
  const request = found && found.state === "approved" ? found : null;
  if (!request) return refuse("not_found", "request", "Waiting for approval");
  if (!input.roles.rider && !input.roles.driver) return refuse("invalid", "roles", "Choose rider, driver or both.");
  await tx.query("SELECT set_config('seats.tenant_id', $1, true)", [request.tenant_id]);
  const rows = await tx.query<{ given_name: string; birth_date: string; phone: string; person_id: string | null; decided_by: string; state: string }>(
    `SELECT given_name, birth_date::text AS birth_date, phone, person_id::text, decided_by::text, state FROM join_request
     WHERE tenant_id = $1::uuid AND request_id = $2::uuid FOR UPDATE`,
    [request.tenant_id, request.request_id],
  );
  const row = rows[0];
  // Approval was read before waiting for this row lock. A competing accept/decline
  // can change it while blocked; never create another contact/link from stale approval.
  if (!row || row.state !== "approved") return refuse("not_found", "request", "Waiting for approval");
  const phone = await verifiedPhone(tx, identity);
  if (!phone) return refuse("invalid", "number", SIGN_IN_FIRST);
  if (phone !== row.phone) return refuse("invalid", "number", OTHER_NUMBER);
  return allOrNothing(tx, async (): Promise<Result<Claimed>> => {
    let personId = row.person_id;
    if (!personId) {
      personId = await insertPerson(tx, request.tenant_id, row.decided_by, clock, {
        givenName: row.given_name,
        birthDate: row.birth_date,
        sex: "unspecified",
        carSeatNeed: "unknown",
        accountState: "record",
      });
      await tx.query(`UPDATE join_request SET person_id = $3::uuid WHERE tenant_id = $1::uuid AND request_id = $2::uuid`, [request.tenant_id, request.request_id, personId]);
    }
    await setTransactionContext(tx, { tenantId: request.tenant_id, actorId: personId, capabilities: [] });
    await pendingNumber(tx, clock, request.tenant_id, personId, phone);
    const contactId = await linkIdentity(tx, identity, clock, { tenantId: request.tenant_id, personId, basis: "join-request", ref: request.request_id });
    if (!contactId) return refuse("invalid", "number", NUMBER_TAKEN);
    await markClaimed(tx, clock, request.tenant_id, personId, contactId);
    await tx.query(`UPDATE join_request SET state = 'accepted' WHERE tenant_id = $1::uuid AND request_id = $2::uuid`, [request.tenant_id, request.request_id]);
    const member = await beginMembership(tx, request.tenant_id, personId, clock, input.roles, { basis: "join-request", requestId: request.request_id });
    if (!member.ok) return member;
    return ok({ tenantId: request.tenant_id, personId, member: true });
  });
}
