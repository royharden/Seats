/**
 * Pure physical-profile and household authority.
 * A household link never creates a parent record. Guardian authority ends at 18
 * on the occurrence date and on the authority date. An independent teen acts
 * for themselves only.
 */
import { ageOn, assertIsoDate } from "./dates.ts";

export type AgeBand = "undated" | "child" | "independent-teen" | "adult";
export type RequestAuthority = "self" | "household-adult" | "guardian";
export type ParentFact = "recorded" | "missing fact" | "ended at 18";

/** Unknown, impossible, or future birth dates stay unknown. Never invent a negative age. */
export function ageYears(birthDate: string | null, on: string): number | null {
  if (!birthDate) return null;
  try {
    assertIsoDate(birthDate);
    assertIsoDate(on);
    const age = ageOn(birthDate, on);
    return age >= 0 ? age : null;
  } catch {
    return null;
  }
}

export function ageBand(age: number | null): AgeBand {
  if (age === null) return "undated";
  if (age < 14) return "child";
  if (age < 18) return "independent-teen";
  return "adult";
}

export function sameHousehold(householdId: string | null, principalHouseholdId: string | null): boolean {
  return householdId !== null && householdId === principalHouseholdId;
}

export interface GuardianFacts {
  principalAge: number | null;
  subjectAgeOnAuthorityDate: number | null;
  subjectAgeOnOccurrence: number | null;
  guardianAccepted: boolean;
}

/** Live guardian authority. A removed, disputed, or proposed link is not accepted. */
export function guardianApplies(facts: GuardianFacts): boolean {
  return facts.principalAge !== null && facts.principalAge >= 18
    && facts.guardianAccepted
    && facts.subjectAgeOnAuthorityDate !== null && facts.subjectAgeOnAuthorityDate < 18
    && facts.subjectAgeOnOccurrence !== null && facts.subjectAgeOnOccurrence < 18;
}

export function requestAuthority(facts: {
  samePerson: boolean;
  guardian: boolean;
  householdAdult: boolean;
}): RequestAuthority | null {
  if (facts.samePerson) return "self";
  if (facts.guardian) return "guardian";
  if (facts.householdAdult) return "household-adult";
  return null;
}

/**
 * What an adult sees for a parent record. Household membership is not an input:
 * sharing a household, or having left one, does not record or restore a parent.
 */
export function parentFact(input: { guardianAccepted: boolean; subjectAge: number | null }): ParentFact {
  if (!input.guardianAccepted || input.subjectAge === null) return "missing fact";
  if (input.subjectAge >= 18) return "ended at 18";
  return "recorded";
}

/** Adult and independent-teen facts used before any ride is placed. */
export function memberFactPowers(age: number | null): {
  band: AgeBand;
  mayRequestForSelf: boolean;
  mayDrive: boolean;
  mayActForHouseholdMember: boolean;
} {
  const band = ageBand(age);
  const adult = band === "adult";
  return {
    band,
    mayRequestForSelf: adult || band === "independent-teen",
    mayDrive: adult,
    mayActForHouseholdMember: adult,
  };
}
