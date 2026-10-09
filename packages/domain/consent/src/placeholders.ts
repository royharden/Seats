/**
 * PLACEHOLDER seats-d02-text-sink
 * In-memory message log until a real sink process and shared schema exist.
 * A later hardening pass replaces it. Do not import another lead's uncommitted tree.
 */
import { Directory, type PersonId, type SinkEvent } from "../../people/src/directory.ts";
import { publishHouseholdNotices, type NoticePlan } from "./consent.ts";

export const PLACEHOLDER_TEXT_SINK = "seats-d02-text-sink";

export class PlaceholderTextSink {
  readonly placeholderId = PLACEHOLDER_TEXT_SINK;
  readonly events: SinkEvent[] = [];

  publish(directory: Directory, personIds: PersonId[], body: string): NoticePlan {
    const plan = publishHouseholdNotices(directory, personIds, body);
    this.events.push(...plan.sent);
    return plan;
  }

  toPhone(phone: string): SinkEvent[] {
    return this.events.filter((event) => event.toPhone === phone);
  }
}
