/**
 * Household members view model (BL-005 A1/A2/A4/A6, BL-002 A4, BL-011 A4). Pure functions over the
 * notice plan and parent-record answers the API returns. The rendered screens and browser journeys
 * wait for the foundation's web runner; no web check is claimed from these.
 */

/** Recipient statuses as @seats/consent planNotices reports them. */
export type RecipientStatus =
  | "receiving"
  | "consent absent"
  | "opted out"
  | "consent disputed"
  | "language needed"
  | "household notices muted"
  | "guardian notice off"
  | "missing fact";

export interface HouseholdRow {
  personId: string;
  name: string;
  notice: "receiving" | "muted" | "consent-pending" | "opted-out" | "guardian notice off";
  line: string | null;
  parentRecord: "recorded" | "missing fact" | "ended at 18" | null;
}

function notice(status: RecipientStatus): HouseholdRow["notice"] {
  switch (status) {
    case "receiving":
      return "receiving";
    case "household notices muted":
      return "muted";
    case "opted out":
    case "consent disputed":
      return "opted-out";
    case "guardian notice off":
      return "guardian notice off";
    default:
      return "consent-pending";
  }
}

/** The line the requesting adult reads; never "delivered" (BL-005 A2). */
function line(name: string, status: RecipientStatus): string | null {
  switch (status) {
    case "receiving":
      return null;
    case "consent absent":
      return `${name} will not get texts until they agree.`;
    case "opted out":
      return `${name} opted out of texts.`;
    case "consent disputed":
      return `${name} disputed a recorded agreement; texts are stopped.`;
    case "language needed":
      return `${name} has not picked a message language yet.`;
    case "household notices muted":
      return `${name} muted household notices.`;
    case "guardian notice off":
      return `${name} turned off notices about this child.`;
    case "missing fact":
      return `${name}: missing fact.`;
  }
}

export type ProfileAgeBand = "undated" | "child" | "independent-teen" | "adult";
export type HouseholdLinkState = "linked" | "separate";

/** View of facts the API already decided. A household link is never a parent record. */
export function memberFactLine(input: {
  ageBand: ProfileAgeBand;
  household: HouseholdLinkState;
  parentRecord: HouseholdRow["parentRecord"];
}): string {
  if (input.household === "separate") {
    return "Not in this household. A separated household grants no household authority.";
  }
  if (input.parentRecord === "ended at 18") {
    return "Parent or guardian record ended at 18. The household link does not restore it.";
  }
  if (input.parentRecord === "recorded") {
    return input.ageBand === "independent-teen"
      ? "Independent teen. A parent or guardian record is separate from the household link."
      : "Parent or guardian record. It is separate from the household link.";
  }
  if (input.ageBand === "adult") return "Adult in this household. A household link is not a parent record.";
  if (input.ageBand === "independent-teen") {
    return "Independent teen. They request rides for themselves. A household link is not a parent record.";
  }
  if (input.ageBand === "child") return "Child in this household. No parent or guardian record is on file.";
  return "Birth date is unknown. No parent record is inferred from the household link.";
}

export function householdScreen(
  rows: ReadonlyArray<{ personId: string; name: string; status: RecipientStatus; parentRecord?: HouseholdRow["parentRecord"] }>,
): HouseholdRow[] {
  return rows.map((row) => ({
    personId: row.personId,
    name: row.name,
    notice: notice(row.status),
    line: line(row.name, row.status),
    parentRecord: row.parentRecord ?? null,
  }));
}
