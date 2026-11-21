/** Canonical internal matching contracts. Keep one definition of policy facts,
 * party legs and snapshots so this producer cannot narrow or drop source data.
 * These type exports confer no authentication or publication authority. */
export type { Occupant } from "../../../policy/src/types.ts";
export type { PartyLeg } from "../../../matching/src/types.ts";
export type { PlaceRef } from "../../../geo/src/types.ts";
export type { ConfirmedDemandSnapshot, SundayMatchScope } from "../../../matching/src/sunday-input.ts";
