/** Pure commitment-window and shared-resource checks. No policy, solver or Node imports, so the web
 * driver screen can use the same rule as the solver without pulling the solver into the browser
 * (packages/policy computes a digest with node:crypto at load, which a browser cannot run). */
import type { DriverOffer } from "./types.ts";

export function parsedCommitment(window: { from: string; to: string } | null | undefined): { from: number; to: number } | null {
  if (!window) return null;
  const from = Date.parse(window.from);
  const to = Date.parse(window.to);
  if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) return null;
  return { from, to };
}

/** Half-open [from, to). A shared endpoint is not an overlap. */
export function intervalsOverlap(left: { from: number; to: number }, right: { from: number; to: number }): boolean {
  return left.from < right.to && right.from < left.to;
}

/** Same physical person or vehicle. Checked intervals reject a real overlap in either direction.
 * A missing or unusable interval is not treated as free time: the direction rule remains. */
export function resourceConflict(
  left: DriverOffer,
  right: DriverOffer,
  leftRequestedIds: readonly string[] = [],
  rightRequestedIds: readonly string[] = [],
): boolean {
  const driver = left.driver.id === right.driver.id;
  const vehicle = left.vehicle.vehicleId === right.vehicle.vehicleId;
  if (!driver && !vehicle) {
    const occupied = new Set([left.driver.id, ...left.rideAlongs.map((person) => person.id), ...leftRequestedIds]
      .filter((id) => typeof id === "string" && id.trim().length > 0));
    const sharedPerson = occupied.has(right.driver.id)
      || right.rideAlongs.some((person) => occupied.has(person.id))
      || rightRequestedIds.some((id) => occupied.has(id));
    if (!sharedPerson) return false;
  }
  const a = parsedCommitment(left.commitmentWindow);
  const b = parsedCommitment(right.commitmentWindow);
  if (a && b) return intervalsOverlap(a, b);
  return left.direction === right.direction;
}
