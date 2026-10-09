import { Directory, type PersonId, type Result, type Seat } from "../../../../../packages/domain/people/src/directory.ts";

export function postHouseholdLink(directory: Directory, actorId: PersonId, otherId: PersonId, startedOn: string): Result<string> {
  return directory.proposeHousehold(actorId, otherId, startedOn);
}

export function postTeenRequest(directory: Directory, personId: PersonId, occurrence: string) {
  return directory.requestAsTeen(personId, occurrence);
}

export function postGuardianRemoval(directory: Directory, adultId: PersonId, minorId: PersonId): { removed: true } {
  directory.removeGuardian(adultId, minorId);
  return { removed: true };
}

export function postJoinCode(directory: Directory, personId: PersonId, code: string) {
  return directory.submitJoinCode(personId, code);
}

export function postJoinApproval(directory: Directory, actorId: PersonId, seat: Seat, requestId: string) {
  return directory.approveJoin(actorId, seat, requestId);
}
