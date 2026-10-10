/**
 * A teenager's own account inside household limits (BL-003 A2–A4, A6, G1). Permitted actions follow
 * the policy rows with no invented guardian condition; drivers are 18 or older; guardian links end at 18.
 */
import type { Tx } from "@seats/db";
import type { AuthorizedContext } from "@seats/shared";
import { ageOn, type IsoDate } from "./dates.ts";
import { partyHold } from "./household.ts";
import { loadProfile, loadProfiles } from "./records.ts";
import { ok, refuse, type Result } from "./result.ts";

const TENANT = "NULLIF(current_setting('seats.tenant_id', true), '')::uuid";
export const DRIVERS_18 = "Drivers must be 18 or older.";

/** BL-003 A6. Under 14 (or no birth date): the invite path only, no login. */
export function signInOptions(birthDate: IsoDate | null, on: IsoDate): { login: boolean; invite: boolean } {
  if (!birthDate || ageOn(birthDate, on) < 14) return { login: false, invite: true };
  return { login: true, invite: true };
}

/** BL-003 A1. The teen home screen in plain words. */
export function teenHome(birthDate: IsoDate, on: IsoDate): { may: string[]; mayNot: string[] } {
  const age = ageOn(birthDate, on);
  return {
    may: ["Request rides for yourself. Each ride is checked against the community's ride rules."],
    mayNot: age < 18 ? ["Drive. Drivers must be 18 or older."] : [],
  };
}

/** BL-003 A4. A truthful refusal; the reason is age, never a guardian link. No driver profile is created here. */
export async function driverEligibility(tx: Tx, personId: string, on: IsoDate): Promise<Result<true>> {
  const profile = await loadProfile(tx, personId);
  if (!profile?.birthDate) return refuse("missing_fact", "birth-date", "Add your birth date first.");
  if (ageOn(profile.birthDate, on) < 18) return refuse("known_policy_denial", "drivers-18", DRIVERS_18);
  return ok(true);
}

/**
 * BL-003 A2. A request from a 14-to-17-year-old is accepted, not held for a guardian link; missing
 * facts still hold it for a leader; a teen with no linked guardian is offered an invitation.
 * Placeholder interface for WP-04, which creates the request record.
 */
export async function requestGate(
  tx: Tx,
  actor: AuthorizedContext,
  riderIds: readonly string[],
  on: IsoDate,
): Promise<{ accepted: true; heldForLeader: boolean; offerGuardianInvitation: boolean }> {
  const hold = await partyHold(tx, riderIds, on);
  const self = await loadProfile(tx, actor.actorId);
  const teen = self?.birthDate ? ageOn(self.birthDate, on) : null;
  let offer = false;
  if (teen !== null && teen >= 14 && teen < 18) {
    const links = await tx.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM guardian_link WHERE tenant_id = ${TENANT} AND minor_id = $1::uuid AND state = 'accepted'`,
      [actor.actorId],
    );
    offer = (links[0]?.n ?? 0) === 0;
  }
  return { accepted: true, heldForLeader: hold.held, offerGuardianInvitation: offer };
}

/** BL-003 A3. What the teen's screen says about who is told of their rides (consented, notices on). */
export async function guardiansTold(tx: Tx, teenId: string, on: IsoDate): Promise<string[]> {
  const teen = await loadProfile(tx, teenId);
  if (!teen?.birthDate || ageOn(teen.birthDate, on) >= 18) return [];
  const rows = await tx.query<{ adult_id: string }>(
    `SELECT g.adult_id::text FROM guardian_link g
     WHERE g.tenant_id = ${TENANT} AND g.minor_id = $1::uuid AND g.state = 'accepted' AND g.notices_on
       AND EXISTS (SELECT 1 FROM text_consent c WHERE c.tenant_id = g.tenant_id AND c.person_id = g.adult_id AND c.state = 'given')`,
    [teenId],
  );
  const adults = await loadProfiles(tx, rows.map((row) => row.adult_id));
  return rows.map((row) => `${adults.get(row.adult_id)?.givenName ?? "Your guardian"} is told about your rides.`);
}
