import type { Directory, PersonId } from "../../../../../packages/domain/people/src/directory.ts";

export interface HouseholdRow {
  personId: PersonId;
  name: string;
  notice: "receiving" | "muted" | "consent-pending" | "opted-out";
  parentRecord: "recorded" | "missing fact";
}

export function householdScreen(directory: Directory, viewerId: PersonId, memberIds: PersonId[], childId: PersonId | null): HouseholdRow[] {
  return memberIds.map((personId) => {
    const person = directory.snapshot(personId);
    let notice: HouseholdRow["notice"] = "consent-pending";
    if (person.texts === "stopped") notice = "opted-out";
    else if (person.texts === "given" && !person.householdNotices) notice = "muted";
    else if (person.texts === "given") notice = "receiving";
    return {
      personId,
      name: person.name,
      notice,
      parentRecord: childId && directory.isOwnChild(personId, childId) ? "recorded" : "missing fact",
    };
  });
}

export function noPhoneEntry(directory: Directory, coordinatorPresent: boolean): string {
  if (!coordinatorPresent) return "Needs coordinator";
  return directory.noPhoneHelp().text;
}
