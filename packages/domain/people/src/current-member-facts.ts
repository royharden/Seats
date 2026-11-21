/**
 * Current member request/supply facts in the caller's tenant transaction.
 * This is a read snapshot, not a publication lock, send grant or assisted/leader scope.
 * Re-read it in the final command transaction; never trust a browser-supplied actor/date.
 */
import { createHash } from "node:crypto";
import type { Tx } from "@seats/db";
import type { AuthorizedContext } from "@seats/shared";
import { ageOn, assertIsoDate } from "./dates.ts";
import { guardianApplies, memberFactPowers, requestAuthority, sameHousehold } from "./profile-authority.ts";
import { loadProfile, NOT_AVAILABLE, type CarSeatNeed, type Sex } from "./records.ts";
import { ok, refuse, type Result } from "./result.ts";

export interface CurrentPersonFacts {
  personId: string;
  age: number | null;
  sex: Sex;
  carSeatNeed: CarSeatNeed;
  householdId: string | null;
  /** Per-principal recorded relation only. A household link cannot create this. */
  principalIsGuardian: boolean;
  requestAuthority: "self" | "household-adult" | "guardian";
  missing: Array<"birth_date" | "sex" | "car_seat_need">;
  revision: { profile: number; authority: string; consent: string };
}

export interface CurrentMemberFacts {
  tenantId: string;
  principalId: string;
  occurrenceDate: string;
  authorityDate: string;
  /** Canonical decimal of the stored tenant_stream version; not occurrence input_version. */
  tenantVersion: string;
  held: boolean;
  people: CurrentPersonFacts[];
}

interface RelationRow extends Record<string, unknown> {
  household_id: string | null;
  principal_household_id: string | null;
  guardian: unknown;
  consent: unknown;
  contacts: unknown;
  household: unknown;
  principal_household: unknown;
  guardian_accepted: boolean;
}

const TENANT = "NULLIF(current_setting('seats.tenant_id', true), '')::uuid";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Existing 0001/0004 tables only. Digests include restrictive transitions and contact replacement;
// no phone/name/DOB or raw consent detail is returned to consumers.
const CURRENT_RELATION_SQL = `SELECT
  hm.household_id::text AS household_id, am.household_id::text AS principal_household_id,
  to_jsonb(hm) AS household, to_jsonb(am) AS principal_household,
  EXISTS (SELECT 1 FROM guardian_link g WHERE g.tenant_id = ${TENANT}
    AND g.adult_id = $1::uuid AND g.minor_id = $2::uuid AND g.state = 'accepted') AS guardian_accepted,
  COALESCE((SELECT jsonb_agg(to_jsonb(g) ORDER BY g.link_id) FROM guardian_link g
    WHERE g.tenant_id = ${TENANT} AND g.adult_id = $1::uuid AND g.minor_id = $2::uuid), '[]'::jsonb) AS guardian,
  COALESCE((SELECT jsonb_agg(to_jsonb(c) ORDER BY c.phone) FROM text_consent c
    WHERE c.tenant_id = ${TENANT} AND c.person_id = $2::uuid), '[]'::jsonb) AS consent,
  COALESCE((SELECT jsonb_agg(to_jsonb(c) ORDER BY c.contact_id) FROM contact_point c
    WHERE c.tenant_id = ${TENANT} AND c.person_id = $2::uuid), '[]'::jsonb) AS contacts
  FROM (SELECT 1) seed
  LEFT JOIN household_member hm ON hm.tenant_id = ${TENANT} AND hm.person_id = $2::uuid
    AND hm.left_on IS NULL AND hm.joined_on <= $3::date
  LEFT JOIN household_member am ON am.tenant_id = ${TENANT} AND am.person_id = $1::uuid
    AND am.left_on IS NULL AND am.joined_on <= $3::date`;

function digest(value: unknown): string {
  // SQL JSONB objects have stable key ordering; arrays are explicitly ordered above.
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

const unavailable = () => refuse("not_found", "person", NOT_AVAILABLE);

/**
 * `actor` must come from current session/ward authorization, with context set on this exact Tx.
 * `authorityDate` is server-observed ward today; occurrenceDate comes from the server occurrence.
 * BL-002 household request rights survive adulthood, while guardian-derived rights end at18.
 * No creator/old-requester/site-admin capability is used as a substitute for current authority.
 */
export async function readCurrentMemberFacts(
  tx: Tx,
  actor: AuthorizedContext,
  personIds: readonly string[],
  occurrenceDate: string,
  authorityDate: string,
): Promise<Result<CurrentMemberFacts>> {
  try { assertIsoDate(occurrenceDate); assertIsoDate(authorityDate); }
  catch { return refuse("invalid", "date", "Use a valid calendar date."); }
  if (!Array.isArray(personIds) || personIds.length === 0
    || !Array.from(personIds).every((id) => typeof id === "string" && UUID.test(id))
    || new Set(personIds.map((id) => id.toLowerCase())).size !== personIds.length) {
    return refuse("invalid", "people", "Choose distinct people.");
  }
  const ids = personIds.map((id) => id.toLowerCase());
  const principalId = actor.actorId.toLowerCase();
  const tenantId = actor.tenantId.toLowerCase();
  const context = await tx.query<{ tenant_id: string; actor_id: string }>(
    `SELECT NULLIF(current_setting('seats.tenant_id', true), '') AS tenant_id,
      NULLIF(current_setting('seats.actor_id', true), '') AS actor_id`,
  );
  if (context[0]?.tenant_id !== tenantId || context[0]?.actor_id !== principalId) return unavailable();
  const memberships = await tx.query<{ capabilities: string[] }>(
    `SELECT capabilities FROM membership WHERE tenant_id = ${TENANT} AND person_id = $1::uuid`, [principalId],
  );
  if (!memberships[0]?.capabilities.includes("member")) return unavailable();
  const principal = await loadProfile(tx, principalId);
  if (!principal || principal.accountState !== "claimed") return unavailable();
  const streams = await tx.query<{ version: number }>(`SELECT version FROM tenant_stream WHERE tenant_id = ${TENANT}`);
  const version = streams[0]?.version;
  if (version === undefined || !Number.isSafeInteger(version) || version < 0) {
    return refuse("version_conflict", "version", "Current version is unavailable.");
  }
  const people: CurrentPersonFacts[] = [];
  for (const personId of ids) {
    const profile = await loadProfile(tx, personId);
    if (!profile || profile.accountState === "merged") return unavailable();
    // Corrupt/future dates stay unknown; never produce negative or invented ages.
    const validAge = (birth: string | null, on: string): number | null => {
      if (!birth) return null;
      try { assertIsoDate(birth); const age = ageOn(birth, on); return age >= 0 ? age : null; }
      catch { return null; }
    };
    const age = validAge(profile.birthDate, occurrenceDate);
    const currentAge = validAge(profile.birthDate, authorityDate);
    const principalAge = validAge(principal.birthDate, authorityDate);
    const relations = await tx.query<RelationRow>(CURRENT_RELATION_SQL, [principalId, personId, authorityDate]);
    const relation = relations[0];
    if (!relation) return unavailable();
    const guardian = guardianApplies({
      principalAge,
      subjectAgeOnAuthorityDate: currentAge,
      subjectAgeOnOccurrence: age,
      guardianAccepted: relation.guardian_accepted === true,
    });
    const household = principalAge !== null && principalAge >= 18
      && sameHousehold(relation.household_id, relation.principal_household_id);
    const authority = requestAuthority({
      samePerson: personId === principalId,
      guardian,
      householdAdult: household,
    });
    // Self follows memberFactPowers. Under 14 cannot request. Unknown age stays a hold.
    if (authority === "self" && age !== null && !memberFactPowers(age).mayRequestForSelf) return unavailable();
    if (!authority) return unavailable();
    const missing: CurrentPersonFacts["missing"] = [];
    if (age === null) missing.push("birth_date");
    if (profile.sex === "unspecified") missing.push("sex");
    if (profile.carSeatNeed === "unknown") missing.push("car_seat_need");
    people.push({
      personId, age, sex: profile.sex, carSeatNeed: profile.carSeatNeed,
      householdId: relation.household_id, principalIsGuardian: guardian, requestAuthority: authority, missing,
      revision: {
        profile: profile.revision,
        authority: digest({ tenantId, principalId, personId, authorityDate, occurrenceDate,
          principalRevision: principal.revision, profileRevision: profile.revision,
          capabilities: [...memberships[0]!.capabilities].sort(), household: relation.household,
          principalHousehold: relation.principal_household, guardian: relation.guardian }),
        consent: digest({ personId, messageLanguage: profile.messageLanguage, householdNotices: profile.householdNotices,
          contacts: relation.contacts, consent: relation.consent }),
      },
    });
  }
  return ok({ tenantId, principalId, occurrenceDate, authorityDate, tenantVersion: String(version),
    held: people.some((person) => person.missing.length > 0), people });
}
