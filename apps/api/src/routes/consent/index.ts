import { publishHouseholdNotices } from "../../../../../packages/domain/consent/src/consent.ts";
import { PlaceholderTextSink } from "../../../../../packages/domain/consent/src/placeholders.ts";
import type { Directory, PersonId } from "../../../../../packages/domain/people/src/directory.ts";

export function postPublish(directory: Directory, personIds: PersonId[], body: string) {
  return publishHouseholdNotices(directory, personIds, body);
}

export function postPublishToSink(sink: PlaceholderTextSink, directory: Directory, personIds: PersonId[], body: string) {
  return sink.publish(directory, personIds, body);
}

export function postStop(directory: Directory, personId: PersonId): { stopped: true } {
  directory.stopTexts(personId);
  return { stopped: true };
}
