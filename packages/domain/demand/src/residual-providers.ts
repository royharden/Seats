/** Availability seams only. Live assistance/history authority belongs to their owning packages. */
import type { Tx } from "@seats/db";
import type { RecentRideSource } from "./recent-rides-placeholder.ts";

export type AssistanceResult = { kind: "known"; byPerson: ReadonlyMap<string, boolean> } | { kind: "unavailable" };
export interface AssistanceStatusSource {
  read(tx: Tx, tenantId: string, personIds: readonly string[], on: string): Promise<AssistanceResult>;
}

/** No authoritative WP09 provider is assigned; no query or inferred negative is supplied. */
export const unavailableAssistance: AssistanceStatusSource = {
  async read() { return { kind: "unavailable" }; },
};

/** No authoritative WP07/WP10 history provider is assigned; empty and unavailable differ. */
export const unavailableRecentRides: RecentRideSource = {
  async ridersInFourWeeksBefore() { return { kind: "unavailable" }; },
};
