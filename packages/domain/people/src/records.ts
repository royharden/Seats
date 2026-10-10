/** Row access shared by the WP-02 modules. Every query runs as seats_app under the tenant context. */
import type { Tx } from "@seats/db";
import type { AuthorizedContext } from "@seats/shared";
import type { IsoDate } from "./dates.ts";

export type Sex = "female" | "male" | "unspecified";
export type CarSeatNeed = "none" | "needed" | "unknown";
export type MessageLanguage = "en" | "es" | "pt-BR";

export interface Profile {
  personId: string;
  givenName: string;
  birthDate: IsoDate | null;
  sex: Sex;
  carSeatNeed: CarSeatNeed;
  accountState: "record" | "claimed";
  messageLanguage: MessageLanguage | null;
  householdNotices: boolean;
  createdBy: string;
  revision: number;
}

interface ProfileRow extends Record<string, unknown> {
  person_id: string;
  given_name: string;
  birth_date: string | null;
  sex: Sex;
  car_seat_need: CarSeatNeed;
  account_state: "record" | "claimed";
  message_language: MessageLanguage | null;
  household_notices: boolean;
  created_by: string;
  revision: number;
}

const PROFILE_COLUMNS = `person_id::text, given_name, birth_date::text AS birth_date, sex, car_seat_need,
  account_state, message_language, household_notices, created_by::text, revision`;

function toProfile(row: ProfileRow): Profile {
  return {
    personId: row.person_id,
    givenName: row.given_name,
    birthDate: row.birth_date,
    sex: row.sex,
    carSeatNeed: row.car_seat_need,
    accountState: row.account_state,
    messageLanguage: row.message_language,
    householdNotices: row.household_notices,
    createdBy: row.created_by,
    revision: row.revision,
  };
}

export async function loadProfile(tx: Tx, personId: string, forUpdate = false): Promise<Profile | null> {
  const rows = await tx.query<ProfileRow>(
    `SELECT ${PROFILE_COLUMNS} FROM people_profile
     WHERE tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid AND person_id = $1::uuid
     ${forUpdate ? "FOR UPDATE" : ""}`,
    [personId],
  );
  const row = rows[0];
  return row ? toProfile(row) : null;
}

export async function loadProfiles(tx: Tx, personIds: readonly string[]): Promise<Map<string, Profile>> {
  const rows = await tx.query<ProfileRow>(
    `SELECT ${PROFILE_COLUMNS} FROM people_profile
     WHERE tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid AND person_id = ANY($1::uuid[])`,
    [personIds],
  );
  return new Map(rows.map((row) => [row.person_id, toProfile(row)]));
}

/** Seats that may act on other people's entry, roster or consent records. A vacant seat carries no authority. */
export const CAPABILITY = {
  member: "member",
  superLeader: "super-leader",
  bishop: "bishop",
  enrollmentCoordinator: "enrollment-coordinator",
  clerk: "clerk",
  assignmentEditor: "assignment-editor",
  rosterViewer: "roster-viewer",
} as const;

export function has(actor: AuthorizedContext, capability: string): boolean {
  return actor.capabilities.includes(capability);
}

/** Leaders who may read the consent status column of the roster (BL-005 A2/A4). */
export function readsRoster(actor: AuthorizedContext): boolean {
  return [CAPABILITY.superLeader, CAPABILITY.bishop, CAPABILITY.clerk, CAPABILITY.rosterViewer, CAPABILITY.enrollmentCoordinator].some(
    (capability) => has(actor, capability),
  );
}

export async function currentHouseholdId(tx: Tx, personId: string): Promise<string | null> {
  const rows = await tx.query<{ household_id: string }>(
    `SELECT household_id::text FROM household_member
     WHERE tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid
       AND person_id = $1::uuid AND left_on IS NULL`,
    [personId],
  );
  return rows[0]?.household_id ?? null;
}

export async function shareHousehold(tx: Tx, a: string, b: string): Promise<boolean> {
  const left = await currentHouseholdId(tx, a);
  return left !== null && left === (await currentHouseholdId(tx, b));
}

export async function liveGuardianLink(tx: Tx, adultId: string, minorId: string): Promise<{ linkId: string; noticesOn: boolean } | null> {
  const rows = await tx.query<{ link_id: string; notices_on: boolean }>(
    `SELECT link_id::text, notices_on FROM guardian_link
     WHERE tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid
       AND adult_id = $1::uuid AND minor_id = $2::uuid AND state = 'accepted'`,
    [adultId, minorId],
  );
  const row = rows[0];
  return row ? { linkId: row.link_id, noticesOn: row.notices_on } : null;
}
