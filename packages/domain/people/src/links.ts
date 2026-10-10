/**
 * Household links between established adults, and leaving a household (BL-002 A3–A5, G1).
 * A one-time link names nobody until the other adult verifies and accepts it. Forming or leaving a
 * household changes household membership only: logins, consent, blocks, parent records and Sunday
 * confirmations are untouched. Shared requests are handed to the demand package to individualize.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Tx } from "@seats/db";
import type { AuthorizedContext, Clock } from "@seats/shared";
import { assertIsoDate, type IsoDate } from "./dates.ts";
import { ADULTS_ACT_FOR_OTHERS, isAdultOn } from "./household.ts";
import { CAPABILITY, currentHouseholdId, has, householdAdults, loadProfile, wardToday } from "./records.ts";
import { ok, refuse, type Result } from "./result.ts";

const TENANT = "NULLIF(current_setting('seats.tenant_id', true), '')::uuid";
const OFFER_DAYS = 7;
export const UNUSABLE_LINK = "This link is no longer usable.";

export function tokenDigest(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** BL-002 A4. An adult with an account makes a one-time link for the other adult, with a chosen start date. */
export async function offerHouseholdLink(
  tx: Tx,
  actor: AuthorizedContext,
  clock: Clock,
  input: { startsOn: IsoDate },
): Promise<Result<{ offerId: string; token: string }>> {
  if (!has(actor, CAPABILITY.member)) return refuse("forbidden", "member", "Only a member can link a household.");
  const self = await loadProfile(tx, actor.actorId);
  if (self?.accountState !== "claimed") return refuse("forbidden", "account", "Sign in to your own account first.");
  if (!(await isAdultOn(tx, actor.actorId, await wardToday(tx, actor.tenantId, clock.now())))) return refuse("forbidden", "adult", ADULTS_ACT_FOR_OTHERS);
  assertIsoDate(input.startsOn);
  const token = randomBytes(24).toString("base64url");
  const offerId = randomUUID();
  const now = clock.now();
  await tx.query(
    `INSERT INTO household_link_offer (tenant_id, offer_id, from_person_id, token_hash, starts_on, state, created_at, expires_at)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::date, 'open', $6::timestamptz, $7::timestamptz)`,
    [actor.tenantId, offerId, actor.actorId, tokenDigest(token), input.startsOn, now.toISOString(), new Date(now.getTime() + OFFER_DAYS * 86_400_000).toISOString()],
  );
  return ok({ offerId, token });
}

/**
 * BL-002 A4. The other adult, signed in to their own account, accepts. One household holds both from
 * the chosen date. The accepting adult leaves a household they held alone; a household with other
 * people in it must be left explicitly first, so nobody is moved without their own act.
 */
export async function acceptHouseholdLink(
  tx: Tx,
  actor: AuthorizedContext,
  clock: Clock,
  input: { token: string },
): Promise<Result<{ householdId: string; startsOn: IsoDate }>> {
  const rows = await tx.query<{ offer_id: string; from_person_id: string; starts_on: string; state: string; expires_at: Date }>(
    `SELECT offer_id::text, from_person_id::text, starts_on::text AS starts_on, state, expires_at
     FROM household_link_offer WHERE tenant_id = ${TENANT} AND token_hash = $1 FOR UPDATE`,
    [tokenDigest(input.token)],
  );
  const offer = rows[0];
  const now = clock.now();
  if (!offer || offer.state !== "open" || offer.expires_at.getTime() <= now.getTime() || offer.from_person_id === actor.actorId) {
    return refuse("not_found", "link", UNUSABLE_LINK);
  }
  const self = await loadProfile(tx, actor.actorId);
  if (self?.accountState !== "claimed") return refuse("forbidden", "account", "Sign in to your own account first.");
  // Review F13: a 14-to-17-year-old cannot join or form a household link for others.
  if (!(await isAdultOn(tx, actor.actorId, await wardToday(tx, actor.tenantId, now)))) return refuse("forbidden", "adult", ADULTS_ACT_FOR_OTHERS);
  const startsOn = offer.starts_on;
  const own = await currentHouseholdId(tx, actor.actorId);
  let householdId = await currentHouseholdId(tx, offer.from_person_id);
  if (own && own === householdId) return refuse("invalid", "already", "You are already in this household.");
  if (own) {
    const others = await tx.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM household_member WHERE tenant_id = ${TENANT} AND household_id = $1::uuid AND left_on IS NULL AND person_id <> $2::uuid`,
      [own, actor.actorId],
    );
    if ((others[0]?.n ?? 0) > 0) return refuse("invalid", "leave-first", "Leave your current household first.");
    await tx.query(`UPDATE household_member SET left_on = $3::date WHERE tenant_id = ${TENANT} AND household_id = $1::uuid AND person_id = $2::uuid`, [
      own,
      actor.actorId,
      startsOn,
    ]);
  }
  if (!householdId) {
    householdId = randomUUID();
    await tx.query(
      `INSERT INTO household (tenant_id, household_id, started_on, created_by, created_at) VALUES ($1::uuid, $2::uuid, $3::date, $4::uuid, $5::timestamptz)`,
      [actor.tenantId, householdId, startsOn, offer.from_person_id, now.toISOString()],
    );
    await tx.query(
      `INSERT INTO household_member (tenant_id, household_id, person_id, joined_on, added_by) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::date, $3::uuid)`,
      [actor.tenantId, householdId, offer.from_person_id, startsOn],
    );
  }
  await tx.query(
    `INSERT INTO household_member (tenant_id, household_id, person_id, joined_on, added_by)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::date, $3::uuid)
     ON CONFLICT (tenant_id, household_id, person_id) DO UPDATE SET joined_on = EXCLUDED.joined_on, left_on = NULL`,
    [actor.tenantId, householdId, actor.actorId, startsOn],
  );
  await tx.query(
    `UPDATE household_link_offer SET state = 'accepted', to_person_id = $2::uuid, decided_at = $3::timestamptz WHERE tenant_id = ${TENANT} AND offer_id = $1::uuid`,
    [offer.offer_id, actor.actorId, now.toISOString()],
  );
  return ok({ householdId, startsOn });
}

/**
 * BL-002 G1. One adult leaves. Each keeps their own account and membership. Shared requests become
 * individual ones each reconfirms (handed to WP-04 through the outbox intent `people.household-left`,
 * a named interface until the demand package consumes it). A leader is told, with no reason.
 */
export async function leaveHousehold(
  tx: Tx,
  actor: AuthorizedContext,
  clock: Clock,
  on: IsoDate,
): Promise<Result<{ householdId: string; reconfirm: string[] }>> {
  const householdId = await currentHouseholdId(tx, actor.actorId);
  if (!householdId) return refuse("not_found", "household", "You are not in a household.");
  const remaining = (await householdAdults(tx, householdId, on)).filter((id) => id !== actor.actorId);
  await tx.query(`UPDATE household_member SET left_on = $3::date WHERE tenant_id = ${TENANT} AND household_id = $1::uuid AND person_id = $2::uuid AND left_on IS NULL`, [
    householdId,
    actor.actorId,
    on,
  ]);
  const now = clock.now().toISOString();
  const reconfirm = [actor.actorId, ...remaining];
  await tx.query(
    `INSERT INTO domain_outbox (tenant_id, outbox_id, command_id, intent, payload, created_at)
     VALUES ($1::uuid, $2::uuid, $3::uuid, 'people.household-left', $4::jsonb, $5::timestamptz)`,
    [actor.tenantId, randomUUID(), randomUUID(), JSON.stringify({ household_id: householdId, left_on: on, reconfirm }), now],
  );
  await tx.query(
    `INSERT INTO people_leader_item (tenant_id, item_id, kind, subject_person_id, detail, created_at)
     VALUES ($1::uuid, $2::uuid, 'household-separation', NULL, jsonb_build_object('household_id', $3::text), $4::timestamptz)`,
    [actor.tenantId, randomUUID(), householdId, now],
  );
  return ok({ householdId, reconfirm });
}
