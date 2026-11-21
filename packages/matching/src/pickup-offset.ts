import type { Direction } from "./types.ts";
/** stopOffsets are outbound PICKUPS or return DROP-OFFS. Every return pickup
 * is the same venue departure anchor0; never compare a ready promise to dropoff. */
export function pickupOffsetMinutes(direction:Direction,stopOffsets:readonly(number|null)[],legIndex:number):number|null|undefined {
  if (!Number.isInteger(legIndex) || legIndex<0 || legIndex>=stopOffsets.length) return undefined;
  return direction==="return" ? 0 : stopOffsets[legIndex];
}
