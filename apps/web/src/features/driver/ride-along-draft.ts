import type { OfferInput } from "./offer-source.ts";
export type OfferLeg = "outbound" | "return";
export type RideAlongDraft = Record<OfferLeg, { personIds: string[]; confirmed: boolean }> & { snapshot: string | null };
/** No list is an affirmative empty declaration until the driver checks it. */
export const newRideAlongDraft = (): RideAlongDraft => ({
  snapshot: null,
  outbound: { personIds: [], confirmed: false }, return: { personIds: [], confirmed: false },
});
export function resetRideAlongConfirmation(draft: RideAlongDraft): RideAlongDraft {
  return { snapshot: draft.snapshot, outbound: { personIds: [...draft.outbound.personIds], confirmed: false },
    return: { personIds: [...draft.return.personIds], confirmed: false } };
}
/** Lifecycle identity only; not server authority. Every observed snapshot change
 * invalidates affirmation, even [] -> unavailable -> [] with the same members. */
export function bindRideAlongSnapshot(draft: RideAlongDraft, snapshot: string): RideAlongDraft {
  return draft.snapshot === snapshot ? draft : { ...resetRideAlongConfirmation(draft), snapshot };
}
export function rideAlongSnapshotKey(expectedVersion: number,
  people: readonly { personId: string; displayName: string }[] | null, occupancySnapshot: string): string {
  return JSON.stringify([expectedVersion, occupancySnapshot, people === null ? null : people.map(p => [p.personId, p.displayName])
    .sort((a, b) => a[0]!.localeCompare(b[0]!))]);
}
export function pinOfferAttempt(input: OfferInput, expectedVersion: number): { input: OfferInput; expectedVersion: number } {
  return { input: structuredClone(input), expectedVersion };
}
export function chooseRideAlong(draft: RideAlongDraft, leg: OfferLeg, personId: string, checked: boolean,
  permittedIds: readonly string[]): RideAlongDraft {
  const ids = new Set(draft[leg].personIds);
  if (checked && permittedIds.includes(personId)) ids.add(personId); else ids.delete(personId);
  return { ...draft, [leg]: { personIds: [...ids], confirmed: false } };
}
/** Display/input guard only. The API independently reauthorizes all people and
 * computes real per-leg seats/restraints; this function grants no authority. */
export function declaredRideAlongs(draft: RideAlongDraft, legs: readonly OfferLeg[], permittedIds: readonly string[] | null): OfferInput["rideAlongs"] | null {
  if (permittedIds === null || !legs.length || new Set(legs).size !== legs.length) return null;
  const result: OfferInput["rideAlongs"] = {};
  for (const leg of legs) {
    const row = draft[leg];
    if (!row.confirmed || row.personIds.some(id => !permittedIds.includes(id))) return null;
    result[leg] = { confirmed: true, personIds: [...row.personIds] };
  }
  return result;
}
