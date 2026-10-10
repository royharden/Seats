/**
 * Invitations (BL-003 A1; extended for BL-006/BL-007 in slice C). The inviter passes the link on;
 * Seats never texts it. Opening needs no session and reveals no name, member or address: every
 * unusable link (expired, revoked, consumed, unknown, another community) gets one neutral answer.
 */
import { randomBytes, randomUUID } from "node:crypto";
import type { Tx } from "@seats/db";
import type { AuthorizedContext, Clock } from "@seats/shared";
import { ageOn, type IsoDate } from "./dates.ts";
import { tokenDigest, UNUSABLE_LINK } from "./links.ts";
import { CAPABILITY, has, liveGuardianLink, loadProfile, wardToday } from "./records.ts";
import { ok, refuse, type Result } from "./result.ts";

const TENANT = "NULLIF(current_setting('seats.tenant_id', true), '')::uuid";
export type InvitationPurpose = "membership" | "teen-activation" | "prepared-entry";

/** Working default lifetime (BL-006 annotation: lifetime and reissue are open). Not a Roy decision. */
export const INVITATION_DAYS = 14;

export interface OpenedInvitation {
  tenantId: string;
  invitationId: string;
  purpose: InvitationPurpose;
  subjectPersonId: string | null;
  inviterId: string;
}

/** BL-003 A1. A linked guardian invites a 14-to-17-year-old to activate the record they already have. */
export async function inviteTeen(tx: Tx, actor: AuthorizedContext, clock: Clock, minorId: string): Promise<Result<{ invitationId: string; token: string }>> {
  const minor = await loadProfile(tx, minorId);
  if (!minor || !(await liveGuardianLink(tx, actor.actorId, minorId))) {
    return refuse("forbidden", "guardian", "Only a linked parent or guardian can invite this person.");
  }
  if (minor.accountState !== "record") return refuse("invalid", "claimed", "This person already has an account.");
  return insertInvitation(tx, actor, clock, "teen-activation", minorId);
}

/**
 * An adult member invites someone to join (BL-006); the invitation names nobody. Review N2:
 * teen-activation and prepared-entry invitations are made only by inviteTeen and prepareEntry, each
 * with its own authority check, never through this general entry point.
 */
export async function createInvitation(
  tx: Tx,
  actor: AuthorizedContext,
  clock: Clock,
  purpose: "membership",
  subjectPersonId: null,
): Promise<Result<{ invitationId: string; token: string }>> {
  if (purpose !== "membership" || subjectPersonId !== null) return refuse("forbidden", "purpose", "That kind of invitation is made elsewhere.");
  if (!has(actor, CAPABILITY.member)) return refuse("forbidden", "member", "Only a member can invite.");
  const inviter = await loadProfile(tx, actor.actorId);
  const today = await wardToday(tx, actor.tenantId, clock.now());
  if (!inviter?.birthDate || ageOn(inviter.birthDate, today) < 18) return refuse("forbidden", "adult", "Only an adult member can invite someone to join.");
  return insertInvitation(tx, actor, clock, "membership", null);
}

/** Writes an invitation after the caller checked its own authority. Not exported from the package index. */
export async function insertInvitation(
  tx: Tx,
  actor: AuthorizedContext,
  clock: Clock,
  purpose: InvitationPurpose,
  subjectPersonId: string | null,
): Promise<Result<{ invitationId: string; token: string }>> {
  const token = randomBytes(24).toString("base64url");
  const invitationId = randomUUID();
  const now = clock.now();
  await tx.query(
    `INSERT INTO invitation (tenant_id, invitation_id, token_hash, inviter_id, subject_person_id, purpose, state, created_at, expires_at)
     VALUES ($1::uuid, $2::uuid, $3, $4::uuid, $5::uuid, $6, 'open', $7::timestamptz, $8::timestamptz)`,
    [actor.tenantId, invitationId, tokenDigest(token), actor.actorId, subjectPersonId, purpose, now.toISOString(), new Date(now.getTime() + INVITATION_DAYS * 86_400_000).toISOString()],
  );
  return ok({ invitationId, token });
}

/** Opens a token without any session. Returns routing data only; the caller shows UNUSABLE_LINK otherwise. */
export async function openInvitation(tx: Tx, clock: Clock, token: string): Promise<Result<OpenedInvitation>> {
  const rows = await tx.query<{ tenant_id: string; invitation_id: string; purpose: InvitationPurpose; subject_person_id: string | null; state: string; expires_at: Date; inviter_id: string }>(
    `SELECT tenant_id::text, invitation_id::text, purpose, subject_person_id::text, state, expires_at, inviter_id::text FROM seats_people_open_invitation($1)`,
    [tokenDigest(token)],
  );
  const row = rows[0];
  if (!row || row.state !== "open" || row.expires_at.getTime() <= clock.now().getTime()) return refuse("not_found", "link", UNUSABLE_LINK);
  return ok({ tenantId: row.tenant_id, invitationId: row.invitation_id, purpose: row.purpose, subjectPersonId: row.subject_person_id, inviterId: row.inviter_id });
}

/** The inviter (or a super-leader) revokes. A link already passed on cannot be recalled, only refused. */
export async function revokeInvitation(tx: Tx, actor: AuthorizedContext, clock: Clock, invitationId: string): Promise<Result<"revoked">> {
  const rows = await tx.query<{ inviter_id: string; state: string }>(
    `SELECT inviter_id::text, state FROM invitation WHERE tenant_id = ${TENANT} AND invitation_id = $1::uuid FOR UPDATE`,
    [invitationId],
  );
  const row = rows[0];
  if (!row || (row.inviter_id !== actor.actorId && !has(actor, CAPABILITY.superLeader))) return refuse("not_found", "invitation", "That invitation is not available.");
  if (row.state !== "open") return refuse("invalid", "state", "That invitation is no longer open.");
  const now = clock.now().toISOString();
  await tx.query(`UPDATE invitation SET state = 'revoked', decided_at = $2::timestamptz WHERE tenant_id = ${TENANT} AND invitation_id = $1::uuid`, [invitationId, now]);
  // BL-006 A4: a partial record started from this link is set aside, never merged.
  await tx.query(
    `UPDATE enrollment_entry SET state = 'set-aside', decided_at = $2::timestamptz WHERE tenant_id = ${TENANT} AND invitation_id = $1::uuid AND state = 'pending'`,
    [invitationId, now],
  );
  return ok("revoked");
}

/** Marks an open invitation consumed inside the accepting transaction; false if it stopped being usable. */
export async function consumeInvitation(tx: Tx, clock: Clock, invitationId: string): Promise<boolean> {
  const rows = await tx.query<{ invitation_id: string }>(
    `UPDATE invitation SET state = 'consumed', decided_at = $2::timestamptz
     WHERE tenant_id = ${TENANT} AND invitation_id = $1::uuid AND state = 'open' AND expires_at > $2::timestamptz
     RETURNING invitation_id::text`,
    [invitationId, clock.now().toISOString()],
  );
  return rows.length === 1;
}

/** The ward-local date and the subject's age on it, for activation rules. */
export async function subjectAgeToday(tx: Tx, tenantId: string, clock: Clock, personId: string): Promise<{ today: IsoDate; age: number | null }> {
  const today = await wardToday(tx, tenantId, clock.now());
  const profile = await loadProfile(tx, personId);
  return { today, age: profile?.birthDate ? ageOn(profile.birthDate, today) : null };
}
