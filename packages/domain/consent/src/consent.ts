import { Directory, type PersonId, type SinkEvent } from "../../people/src/directory.ts";

export interface NoticePlan {
  sent: SinkEvent[];
  pending: string[];
}

/** BL-005. Household publication never texts a person who has not consented on the current number. */
export function publishHouseholdNotices(directory: Directory, personIds: PersonId[], body: string): NoticePlan {
  const sent = directory.publishAssignment(personIds, body, "household");
  const sentIds = new Set(sent.map((event) => event.toPersonId));
  const pending = personIds.filter((id) => !sentIds.has(id)).map((id) => {
    const person = directory.snapshot(id);
    if (person.texts === "stopped") return `${person.name} opted out`;
    return `${person.name} will not get texts until they agree`;
  });
  return { sent, pending };
}
