/**
 * Account and community-entry view models (BL-003 A1/A6, BL-006 G2, BL-009 A1). Pure functions over
 * data the API returns; no store, no network. The rendered React screens and their browser journeys
 * wait for D13's web runner (I-D14-answer-001 item 4); no web check is claimed from these.
 */

export interface AccountScreen {
  title: string;
  may: string[];
  mayNot: string[];
  signIn: "login" | "invite-only";
  participationNotice: string;
}

/** Same text as @seats/people PARTICIPATION_NOTICE (BL-006 G2): own statement, Seats only coordinates. */
export const PARTICIPATION_NOTICE =
  "Your attestation is your own statement. Seats only coordinates rides between members. It does not check, approve or vouch for drivers or riders.";

function ageOn(birthDate: string, on: string): number {
  const [by, bm, bd] = birthDate.split("-").map(Number) as [number, number, number];
  const [oy, om, od] = on.split("-").map(Number) as [number, number, number];
  let years = oy - by;
  if (om < bm || (om === bm && od < bd)) years -= 1;
  return years;
}

/**
 * BL-003 A6: under 14 (or no birth date) sees the invite path and no login. BL-003 A1: a teen's home
 * lists in plain words what they may and may not do; driving is refused for age only.
 */
export function accountScreen(input: { signedIn: boolean; birthDate: string | null; on: string }): AccountScreen {
  const age = input.birthDate ? ageOn(input.birthDate, input.on) : null;
  if (age === null || age < 14) {
    return { title: "Community entry", may: [], mayNot: ["Sign in"], signIn: "invite-only", participationNotice: PARTICIPATION_NOTICE };
  }
  if (!input.signedIn) {
    return { title: "Community entry", may: ["Join as the roles you choose"], mayNot: [], signIn: "login", participationNotice: PARTICIPATION_NOTICE };
  }
  return {
    title: age < 18 ? "Teen home screen" : "Home",
    may: ["Request rides for yourself. Each ride is checked against the community's ride rules."],
    mayNot: age < 18 ? ["Drive. Drivers must be 18 or older."] : [],
    signIn: "login",
    participationNotice: PARTICIPATION_NOTICE,
  };
}

/** BL-009 A1/A4: the no-phone help text comes from the API (it names the coordinator seat or says it is empty). */
export function noPhoneEntry(help: { seatFilled: boolean; text: string }): { status: "help" | "Needs coordinator"; text: string } {
  return { status: help.seatFilled ? "help" : "Needs coordinator", text: help.text };
}
