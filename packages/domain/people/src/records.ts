/** Row access shared by the WP-02 modules. Every query runs as seats_app under the tenant context. */
import type { Tx } from "@seats/db";
import type { AuthorizedContext } from "@seats/shared";
import type { IsoDate } from "./dates.ts";

export type Sex = "female" | "male" | "unspecified";
export type CarSeatNeed = "none" | "needed" | "unknown";
export type MessageLanguage = "en" | "es" | "pt-BR";

/**
 * Review F21: one neutral refusal for another person's record, whether it is missing or simply not the
 * actor's to change, so a refusal never confirms that an id exists or names the person.
 */
export const NOT_AVAILABLE = "That person is not available.";

export interface Profile {
  personId: string;
  givenName: string;
  birthDate: IsoDate | null;
  sex: Sex;
  carSeatNeed: CarSeatNeed;
  accountState: "record" | "claimed" | "merged";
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
  account_state: "record" | "claimed" | "merged";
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

/**
 * The ward-local calendar date of now, from the tenant's IANA timezone. The tenant row is under forced
 * RLS (migration 0003), so it is visible only inside that ward's context; anything else is a programming
 * error, never a silent fallback to another calendar.
 */
export async function wardToday(tx: Tx, tenantId: string, now: Date): Promise<IsoDate> {
  const rows = await tx.query<{ timezone: string }>(`SELECT timezone FROM tenant WHERE tenant_id = $1::uuid`, [tenantId]);
  const zone = rows[0]?.timezone;
  if (!zone) throw new Error("wardToday: the ward is not this transaction's context");
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** Current adults (18 or older on `on`) of a household. People with no birth date are not counted. */
export async function householdAdults(tx: Tx, householdId: string, on: IsoDate): Promise<string[]> {
  const rows = await tx.query<{ person_id: string; birth_date: string | null }>(
    `SELECT m.person_id::text, p.birth_date::text AS birth_date
     FROM household_member m JOIN people_profile p ON p.tenant_id = m.tenant_id AND p.person_id = m.person_id
     WHERE m.tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid
       AND m.household_id = $1::uuid AND m.left_on IS NULL AND p.account_state <> 'merged'`,
    [householdId],
  );
  return rows
    .filter((row) => {
      if (!row.birth_date) return false;
      const [by, bm, bd] = row.birth_date.split("-").map(Number) as [number, number, number];
      const [oy, om, od] = on.split("-").map(Number) as [number, number, number];
      let years = oy - by;
      if (om < bm || (om === bm && od < bd)) years -= 1;
      return years >= 18;
    })
    .map((row) => row.person_id);
}