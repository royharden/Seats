/**
 * Joining a community after proving a number (BL-006 A1–A4, G1; BL-007 A1–A4; BL-006 A3 join code).
 * The person starts from an invitation (membership or a clerk-prepared entry) or from an approved
 * join-code request, confirms a code sent to the number they chose, and accepts membership with the
 * roles they chose. Membership, role choice and text consent stay three separate facts: this module
 * creates no consent. Every unusable link gets the same neutral answer.
 */
import { randomUUID } from "node:crypto";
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
import { CODE_LIMIT, CODE_TTL, CODE_WINDOW, codeHash, newCode } from "./verify.ts";
import { NEUTRAL_CODE_FAILURE, createSession, verifyCode, type Issued, type SignedIn } from "./sign-in.ts";

export const ADULTS_ONLY = "This invitation is for adults. A parent or guardian adds anyone under 18.";
export const NUMBER_TAKEN = "That number already signs in an account. Sign in with it instead, or use a different number.";

async function issueSignUp(tx: Tx, clock: Clock, tenantId: string, personId: string, phone: string): Promise<Issued> {
  const now = clock.now().toISOString();
  await tx.query(
    `UPDATE contact_point SET state = 'abandoned' WHERE tenant_id = $1::uuid AND person_id = $2::uuid AND kind = 'phone' AND state = 'pending'`,
    [tenantId, personId],
  );
  const contactId = randomUUID();
  await tx.query(
    `INSERT INTO contact_point (tenant_id, contact_id, person_id, kind, value, state, sign_in, added_by, created_at)
     VALUES ($1::uuid, $2::uuid, $3::uuid, 'phone', $4, 'pending', true, $3::uuid, $5::timestamptz)`,
    [tenantId, contactId, personId, phone, now],
  );
  const challengeId = randomUUID();
  const code = newCode();
  const rows = await tx.query<{ deliver: boolean }>(
    `SELECT seats_auth_issue_bound($1::uuid, 'sign-up', 'phone', $2, $3::uuid, $4::uuid, $5::uuid, $6, $7::timestamptz, $8::interval, $9, $10::interval) AS deliver`,
    [challengeId, phone, tenantId, personId, contactId, codeHash(challengeId, code), now, CODE_TTL, CODE_LIMIT, CODE_WINDOW],
  );
  return {
    challengeId,
    message: "Enter the code we sent.",
    delivery: rows[0]?.deliver ? { purpose: "sign-up", kind: "phone", to: phone, code } : null,
  };
}

/** Review N5: the number this challenge proved is still the pending one for this attempt. */
export async function stillPending(tx: Tx, found: { tenant_id: string; contact_id: string | null }): Promise<boolean> {
  const rows = await tx.query<{ state: string }>(`SELECT state FROM contact_point WHERE tenant_id = $1::uuid AND contact_id = $2::uuid FOR UPDATE`, [
    found.tenant_id,
    found.contact_id,
  ]);
  return rows[0]?.state === "pending";
}

/**
 * Claims the subject with the verified number. Review N5: only a number still pending for this attempt;
 * an older unexpired challenge whose number a later start replaced cannot verify it. Returns false then.
 */
async function claimWithNumber(tx: Tx, clock: Clock, found: { tenant_id: string; person_id: string; contact_id: string | null }): Promise<boolean> {
  const now = clock.now().toISOString();
  const verified = await tx.query<{ contact_id: string }>(
    `UPDATE contact_point SET state = 'verified', verified_at = $3::timestamptz
     WHERE tenant_id = $1::uuid AND contact_id = $2::uuid AND state = 'pending' RETURNING contact_id::text`,
    [found.tenant_id, found.contact_id, now],
  );
  if (verified.length !== 1) return false;
  await tx.query(`UPDATE people_profile SET account_state = 'claimed', revision = revision + 1 WHERE tenant_id = $1::uuid AND person_id = $2::uuid`, [
    found.tenant_id,
    found.person_id,
  ]);
  return true;
}

// ---------------------------------------------------------------------------------------------
// From an invitation (BL-006 A1/A2/A4, G1) or a prepared entry (BL-007 A2/A4)

/**
 * Starts joining from a link. A membership invitation makes a partial record and a pending entry (set
 * aside, never merged, if the inviter revokes the link); a prepared entry uses the record the clerk made.
 * Adults only: an invitation never creates an adult membership for a minor (BL-006 conditions).
 */
export async function startInvitedJoin(
  tx: Tx,
  clock: Clock,
  input: { token: string; phone: string; givenName?: string; birthDate?: string; expectedTenantId?: string },
): Promise<Result<Issued & { entryId: string }>> {
  const opened = await openInvitation(tx, clock, input.token);
  if (!opened.ok || (opened.value.purpose !== "membership" && opened.value.purpose !== "prepared-entry")) return refuse("not_found", "link", UNUSABLE_LINK);
  // BL-006 G1: a link for another community, opened from this community's page, is just as unusable.
  if (input.expectedTenantId && input.expectedTenantId !== opened.value.tenantId) return refuse("not_found", "link", UNUSABLE_LINK);
  const { tenantId, invitationId, inviterId, purpose } = opened.value;
  await setTransactionContext(tx, { tenantId, actorId: inviterId, capabilities: [] });
  const today = await wardToday(tx, tenantId, clock.now());
  const pending = await tx.query<{ entry_id: string; subject_person_id: string }>(
    `SELECT entry_id::text, subject_person_id::text FROM enrollment_entry WHERE tenant_id = $1::uuid AND invitation_id = $2::uuid AND state = 'pending'`,
    [tenantId, invitationId],
  );
  let entryId = pending[0]?.entry_id ?? null;
  let subjectId = pending[0]?.subject_person_id ?? opened.value.subjectPersonId;
  if (purpose === "membership" && !entryId) {
    if (!input.givenName?.trim() || !input.birthDate) return refuse("invalid", "details", "Enter your first name and birth date.");
    assertIsoDate(input.birthDate);
    if (ageOn(input.birthDate, today) < 18) return refuse("known_policy_denial", "adult", ADULTS_ONLY);
    subjectId = await insertPerson(tx, tenantId, inviterId, clock, {
      givenName: input.givenName.trim(),
      birthDate: input.birthDate,
      sex: "unspecified",
      carSeatNeed: "unknown",
      accountState: "record",
    });
    entryId = randomUUID();
    await tx.query(
      `INSERT INTO enrollment_entry (tenant_id, entry_id, subject_person_id, preparer_id, kind, state, invitation_id, created_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'with-phone', 'pending', $5::uuid, $6::timestamptz)`,
      [tenantId, entryId, subjectId, inviterId, invitationId, clock.now().toISOString()],
    );
  }
  if (!subjectId || !entryId) return refuse("not_found", "link", UNUSABLE_LINK);
  // Review F11: the code is issued for the subject in its own context, never for a caller-chosen person.
  await setTransactionContext(tx, { tenantId, actorId: subjectId, capabilities: [] });
  const subject = await loadProfile(tx, subjectId);
  if (subject?.accountState !== "record") return refuse("not_found", "link", UNUSABLE_LINK);
  // Review N5: an undated record is not taken for an adult.
  if (!subject.birthDate || ageOn(subject.birthDate, today) < 18) return refuse("known_policy_denial", "adult", ADULTS_ONLY);
  const issued = await issueSignUp(tx, clock, tenantId, subjectId, input.phone);
  return ok({ ...issued, entryId });
}

/**
 * Completes joining: the code proves the number, the person accepts membership with the roles they
 * chose and an optional message language. A number that already signs in an account is refused; when
 * that account may be the same person (a prepared entry for an existing member, BL-007 A4), a link
 * candidate is recorded for both sides and the entry stays pending: nobody is merged.
 */
export async function completeInvitedJoin(
  tx: Tx,
  clock: Clock,
  input: { token: string; challengeId: string; code: string; roles: Roles; messageLanguage?: string },
): Promise<Result<SignedIn>> {
  const found = await verifyCode(tx, clock, input.challengeId, input.code);
  if (!found || found.purpose !== "sign-up") return refuse("invalid", "code", NEUTRAL_CODE_FAILURE);
  const opened = await openInvitation(tx, clock, input.token);
  if (!opened.ok || opened.value.tenantId !== found.tenant_id) return refuse("not_found", "link", UNUSABLE_LINK);
  await setTransactionContext(tx, { tenantId: found.tenant_id, actorId: found.person_id, capabilities: [] });
  const entry = await tx.query<{ entry_id: string }>(
    `SELECT entry_id::text FROM enrollment_entry WHERE tenant_id = $1::uuid AND invitation_id = $2::uuid AND subject_person_id = $3::uuid AND state = 'pending'`,
    [found.tenant_id, opened.value.invitationId, found.person_id],
  );
  const entryId = entry[0]?.entry_id;
  if (!entryId) return refuse("not_found", "link", UNUSABLE_LINK);
  if (found.value_taken) {
    // BL-007 A4: a link candidate for both sides, recorded inside the database so the owner is never named here.
    await tx.query(`SELECT seats_people_note_number_owner($1::uuid, $2::timestamptz)`, [input.challengeId, clock.now().toISOString()]);
    return refuse("invalid", "number", NUMBER_TAKEN);
  }
  if (!(await stillPending(tx, found))) return refuse("invalid", "code", NEUTRAL_CODE_FAILURE);
  if (!(await consumeInvitation(tx, clock, opened.value.invitationId))) return refuse("not_found", "link", UNUSABLE_LINK);
  if (!(await claimWithNumber(tx, clock, found))) throw new Error("the proven number is no longer pending");
  await tx.query(`UPDATE enrollment_entry SET state = 'accepted', decided_at = $3::timestamptz WHERE tenant_id = $1::uuid AND entry_id = $2::uuid`, [
    found.tenant_id,
    entryId,
    clock.now().toISOString(),
  ]);
  const member = await beginMembership(tx, found.tenant_id, found.person_id, clock, input.roles, {
    basis: "invitation",
    invitationId: opened.value.invitationId,
  });
  if (!member.ok) return member;
  if (input.messageLanguage !== undefined) {
    const self = { tenantId: found.tenant_id, actorId: found.person_id, capabilities: ["member"] };
    const saved = await saveLanguages(tx, self, clock, found.person_id, { messageLanguage: input.messageLanguage, spoken: [] });
    if (!saved.ok) return saved;
  }
  const sessionToken = await createSession(tx, input.challengeId, clock);
  return ok({ tenantId: found.tenant_id, personId: found.person_id, claimed: true, sessionToken });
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

/** After a super-leader approved, the applicant asks for a code to the number they gave. */
export async function startApprovedJoin(tx: Tx, clock: Clock, input: { statusToken: string }): Promise<Result<Issued>> {
  const request = await approvedRequest(tx, input.statusToken);
  if (!request) return refuse("not_found", "request", "Waiting for approval");
  await tx.query("SELECT set_config('seats.tenant_id', $1, true)", [request.tenant_id]);
  const rows = await tx.query<{ given_name: string; birth_date: string; phone: string; person_id: string | null; decided_by: string }>(
    `SELECT given_name, birth_date::text AS birth_date, phone, person_id::text, decided_by::text FROM join_request
     WHERE tenant_id = $1::uuid AND request_id = $2::uuid FOR UPDATE`,
    [request.tenant_id, request.request_id],
  );
  const row = rows[0];
  if (!row) return refuse("not_found", "request", "Waiting for approval");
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
  return ok(await issueSignUp(tx, clock, request.tenant_id, personId, row.phone));
}

/** The applicant confirms the code and accepts membership with their chosen roles. No consent is created. */
export async function completeApprovedJoin(
  tx: Tx,
  clock: Clock,
  input: { statusToken: string; challengeId: string; code: string; roles: Roles },
): Promise<Result<SignedIn>> {
  const found = await verifyCode(tx, clock, input.challengeId, input.code);
  if (!found || found.purpose !== "sign-up") return refuse("invalid", "code", NEUTRAL_CODE_FAILURE);
  const request = await approvedRequest(tx, input.statusToken);
  if (!request || request.tenant_id !== found.tenant_id) return refuse("not_found", "request", "Waiting for approval");
  await setTransactionContext(tx, { tenantId: found.tenant_id, actorId: found.person_id, capabilities: [] });
  const bound = await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM join_request WHERE tenant_id = $1::uuid AND request_id = $2::uuid AND person_id = $3::uuid`,
    [found.tenant_id, request.request_id, found.person_id],
  );
  if ((bound[0]?.n ?? 0) !== 1) return refuse("not_found", "request", "Waiting for approval");
  if (found.value_taken) return refuse("invalid", "number", NUMBER_TAKEN);
  if (!(await claimWithNumber(tx, clock, found))) return refuse("invalid", "code", NEUTRAL_CODE_FAILURE);
  await tx.query(`UPDATE join_request SET state = 'accepted' WHERE tenant_id = $1::uuid AND request_id = $2::uuid`, [found.tenant_id, request.request_id]);
  const member = await beginMembership(tx, found.tenant_id, found.person_id, clock, input.roles, { basis: "join-request", requestId: request.request_id });
  if (!member.ok) return member;
  const sessionToken = await createSession(tx, input.challengeId, clock);
  return ok({ tenantId: found.tenant_id, personId: found.person_id, claimed: true, sessionToken });
}
