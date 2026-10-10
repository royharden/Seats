/**
 * People records and traveler facts inside a household (BL-011, BL-002 A1/A3, BL-004 A4).
 * Sex, age and car-seat need are asked with a reason, may be declined, and are never inferred.
 * A claimed adult's details belong to that adult alone.
 */
import { randomUUID } from "node:crypto";
import type { Tx } from "@seats/db";
import type { AuthorizedContext, Clock } from "@seats/shared";
import { ageOn, assertIsoDate, type IsoDate } from "./dates.ts";
import { attestParent } from "./guardian.ts";
import {
  CAPABILITY,
  currentHouseholdId,
  has,
  liveGuardianLink,
  loadProfile,
  loadProfiles,
  shareHousehold,
  type CarSeatNeed,
  type Profile,
  type Sex,
} from "./records.ts";
import { ok, refuse, type Result } from "./result.ts";

/** BL-011 A1. Shown beside each of the three questions. */
export const FACT_REASON = "Used only to check who may ride together.";

export const FACT_QUESTIONS = [
  { fact: "sex", reason: FACT_REASON },
  { fact: "birth_date", reason: FACT_REASON },
  { fact: "car_seat_need", reason: FACT_REASON },
] as const;

export interface TravelerInput {
  givenName: string;
  /** null = declined; never guessed. */
  birthDate: IsoDate | null;
  /** null = declined; stored as "unspecified" (BL-011 A2). */
  sex: "female" | "male" | null;
  /** "not-sure" is stored as unknown, never as none (BL-011 A2). */
  carSeatNeed: "none" | "needed" | "not-sure";
  /** Optional phone for a person who may later claim this record (BL-002 A1). */
  phone?: string | null;
  /** BL-011 A3. The adding adult's own tick for a child under 18. */
  iAmParentOrGuardian?: boolean;
}

function storedSex(value: TravelerInput["sex"]): Sex {
  return value ?? "unspecified";
}

function storedSeat(value: TravelerInput["carSeatNeed"]): CarSeatNeed {
  return value === "not-sure" ? "unknown" : value;
}

/**
 * Creates the global person (server-generated id, through the seats_people_new_person function; the
 * app role cannot write the person table directly) and this community's profile, and nothing else.
 */
export async function insertPerson(
  tx: Tx,
  tenantId: string,
  createdBy: string,
  clock: Clock,
  input: { givenName: string; birthDate: IsoDate | null; sex: Sex; carSeatNeed: CarSeatNeed; accountState: "record" | "claimed" },
): Promise<string> {
  const now = clock.now().toISOString();
  if (input.birthDate !== null) assertIsoDate(input.birthDate);
  const created = await tx.query<{ id: string }>(`SELECT seats_people_new_person($1, $2::timestamptz)::text AS id`, [input.givenName, now]);
  const personId = created[0]?.id ?? "";
  await tx.query(
    `INSERT INTO people_profile
       (tenant_id, person_id, given_name, birth_date, sex, car_seat_need, account_state, created_by, created_at)
     VALUES ($1::uuid, $2::uuid, $3, $4::date, $5, $6, $7, $8::uuid, $9::timestamptz)`,
    [tenantId, personId, input.givenName, input.birthDate, input.sex, input.carSeatNeed, input.accountState, createdBy, now],
  );
  return personId;
}

/** The actor's current household, created on `on` with the actor as its first member if none exists. */
export async function ensureHousehold(tx: Tx, actor: AuthorizedContext, clock: Clock, on: IsoDate): Promise<string> {
  const existing = await currentHouseholdId(tx, actor.actorId);
  if (existing) return existing;
  const householdId = randomUUID();
  await tx.query(
    `INSERT INTO household (tenant_id, household_id, started_on, created_by, created_at)
     VALUES ($1::uuid, $2::uuid, $3::date, $4::uuid, $5::timestamptz)`,
    [actor.tenantId, householdId, on, actor.actorId, clock.now().toISOString()],
  );
  await tx.query(
    `INSERT INTO household_member (tenant_id, household_id, person_id, joined_on, added_by)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::date, $3::uuid)`,
    [actor.tenantId, householdId, actor.actorId, on],
  );
  return householdId;
}

/** A household adult adds a traveler or a spouse's record (BL-011 A1–A3, BL-002 A1). No consent is created. */
export async function addHouseholdPerson(
  tx: Tx,
  actor: AuthorizedContext,
  clock: Clock,
  input: TravelerInput,
  on: IsoDate,
): Promise<Result<{ personId: string; householdId: string; guardianLinkId: string | null }>> {
  if (!has(actor, CAPABILITY.member)) return refuse("forbidden", "member", "Only a member can add people to a household.");
  if (!input.givenName.trim()) return refuse("invalid", "name", "Enter a first name.");
  const householdId = await ensureHousehold(tx, actor, clock, on);
  const personId = await insertPerson(tx, actor.tenantId, actor.actorId, clock, {
    givenName: input.givenName.trim(),
    birthDate: input.birthDate,
    sex: storedSex(input.sex),
    carSeatNeed: storedSeat(input.carSeatNeed),
    accountState: "record",
  });
  await tx.query(
    `INSERT INTO household_member (tenant_id, household_id, person_id, joined_on, added_by)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::date, $5::uuid)`,
    [actor.tenantId, householdId, personId, on, actor.actorId],
  );
  if (input.phone) {
    // Only an adult's record may later be claimed by a code to this number (decisions.T2-005). A minor's
    // or an undated record's number is kept for texts only; minors activate by guardian invitation.
    const claimable = input.birthDate !== null && ageOn(input.birthDate, on) >= 18;
    await tx.query(
      `INSERT INTO contact_point (tenant_id, contact_id, person_id, kind, value, state, sign_in, added_by, created_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'phone', $4, 'unverified', $7, $5::uuid, $6::timestamptz)`,
      [actor.tenantId, randomUUID(), personId, input.phone, actor.actorId, clock.now().toISOString(), claimable],
    );
  }
  let guardianLinkId: string | null = null;
  if (input.iAmParentOrGuardian) {
    const attested = await attestParent(tx, actor, clock, personId, on);
    if (!attested.ok) return attested;
    guardianLinkId = attested.value;
  }
  return ok({ personId, householdId, guardianLinkId });
}

/**
 * Who may change a person's details. A claimed adult: only themselves (BL-002 A3, BL-011 G1).
 * An unclaimed record: a live parent-or-guardian or an adult currently in the same household.
 * Having created the record grants nothing once the households separate (BL-002 G1).
 */
export async function mayManage(tx: Tx, actor: AuthorizedContext, target: Profile): Promise<boolean> {
  if (target.personId === actor.actorId) return true;
  if (target.accountState !== "record") return false;
  if (await liveGuardianLink(tx, actor.actorId, target.personId)) return true;
  return shareHousehold(tx, actor.actorId, target.personId);
}

/**
 * Who may request a ride for a person (BL-002 A3, `A §B`): the person, any current member of the
 * same household, or a live parent-or-guardian. Requesting gives no authority over their account.
 */
export async function mayRequestFor(tx: Tx, actor: AuthorizedContext, personId: string): Promise<boolean> {
  if (personId === actor.actorId) return true;
  if (await liveGuardianLink(tx, actor.actorId, personId)) return true;
  return shareHousehold(tx, actor.actorId, personId);
}

export interface FactPatch {
  birthDate?: IsoDate | null;
  sex?: "female" | "male" | null;
  carSeatNeed?: "none" | "needed" | "not-sure";
}

export async function updateFacts(
  tx: Tx,
  actor: AuthorizedContext,
  personId: string,
  expectedRevision: number,
  patch: FactPatch,
): Promise<Result<{ revision: number }>> {
  const target = await loadProfile(tx, personId, true);
  if (!target) return refuse("not_found", "person", "That person is not available.");
  if (!(await mayManage(tx, actor, target))) {
    return refuse("forbidden", "own-details", `Only ${target.givenName} can change ${target.givenName}'s details.`);
  }
  if (target.revision !== expectedRevision) return refuse("version_conflict", "revision", "These details changed. Reload and try again.");
  const birthDate = patch.birthDate === undefined ? target.birthDate : patch.birthDate;
  if (birthDate !== null) assertIsoDate(birthDate);
  const sex = patch.sex === undefined ? target.sex : storedSex(patch.sex);
  const seat = patch.carSeatNeed === undefined ? target.carSeatNeed : storedSeat(patch.carSeatNeed);
  await tx.query(
    `UPDATE people_profile SET birth_date = $2::date, sex = $3, car_seat_need = $4, revision = revision + 1
     WHERE tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid AND person_id = $1::uuid`,
    [personId, birthDate, sex, seat],
  );
  return ok({ revision: target.revision + 1 });
}

export interface TravelerFacts {
  personId: string;
  sex: Sex;
  age: number | null;
  carSeatNeed: CarSeatNeed;
  /** Facts a leader must settle before this person is placed in any car. */
  missing: Array<"sex" | "birth_date" | "car_seat_need">;
}

/**
 * The only person facts the pairing rules read, judged on the Sunday in question.
 * Spoken languages, names, surnames and addresses are deliberately absent (BL-010 A2, BL-011 A2/G3).
 */
export async function travelerFacts(tx: Tx, personIds: readonly string[], on: IsoDate): Promise<TravelerFacts[]> {
  const profiles = await loadProfiles(tx, personIds);
  return personIds.map((personId) => {
    const profile = profiles.get(personId);
    if (!profile) return { personId, sex: "unspecified", age: null, carSeatNeed: "unknown", missing: ["sex", "birth_date", "car_seat_need"] };
    const missing: TravelerFacts["missing"] = [];
    if (profile.sex === "unspecified") missing.push("sex");
    if (profile.birthDate === null) missing.push("birth_date");
    if (profile.carSeatNeed === "unknown") missing.push("car_seat_need");
    return {
      personId,
      sex: profile.sex,
      age: profile.birthDate ? ageOn(profile.birthDate, on) : null,
      carSeatNeed: profile.carSeatNeed,
      missing,
    };
  });
}

/** BL-011 A2. A party with any missing fact is held for a leader and placed in no car. */
export async function partyHold(
  tx: Tx,
  personIds: readonly string[],
  on: IsoDate,
): Promise<{ held: boolean; missing: Array<{ personId: string; facts: TravelerFacts["missing"] }> }> {
  const facts = await travelerFacts(tx, personIds, on);
  const missing = facts.filter((fact) => fact.missing.length > 0).map((fact) => ({ personId: fact.personId, facts: fact.missing }));
  return { held: missing.length > 0, missing };
}
