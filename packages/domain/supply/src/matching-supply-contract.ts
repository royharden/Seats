/** PROVISIONAL type-only bridge. Replace with canonical imports when integrated.
 * Exact selected structures from Git 70a1010137d674ba36e74112141c3fed6c4741f6:
 * packages/{matching,policy,geo}/src/types.ts; snapshot wrapper from frozen342
 * sunday-input.ts (60138ec653c2). No runtime policy or matching implementation.
 */
export interface PlaceRef { placeId: string; revision: number }
export type RestraintKind = "infant_seat" | "convertible_seat" | "booster_seat";
export interface PersonFacts { id: string; sex: "male" | "female" | null; birthDate: string | null }
export interface DriverFacts extends PersonFacts { licenseAttested: boolean | null; fullTimeMissionary: boolean | null }
export interface Occupant extends PersonFacts {
  role: "rider" | "ride_along";
  inDriverHousehold: boolean | null;
  /** Provisional D48 household-matching-contract-001; actual selected current
   * SQL supplies this before per-offer route composition derives relativity. */
  householdMembership?:{householdId:string|null;sourceRevision:string};
  restraint: { kind: RestraintKind; suppliedBy: "rider" | "vehicle" } | null;
  seatOccupyingEquipment: number;
  travelNeeds: readonly { code: string; representable: boolean }[];
}
export interface Vehicle {
  vehicleId: string;
  declaredSeats: number | null;
  restraintPositions: readonly { positionId: string; fits: readonly RestraintKind[] }[] | null;
  providedRestraints: readonly RestraintKind[];
  supportedNeeds: readonly string[] | null;
}
export interface LegConditions {
  directionMatches: boolean;
  withinTimeWindow: boolean | null;
  driverAvailable: boolean | null;
  vehicleAvailable: boolean | null;
  membershipActive: boolean | null;
  requiredFacts: readonly { name: string; known: boolean }[];
}
export type Direction = "outbound" | "return";
export type DriverTier = "ready" | "ask_others_first" | "emergency";
export interface DriverOffer {
  offerId: string;
  driver: DriverFacts;
  vehicle: Vehicle;
  direction: Direction;
  origin: PlaceRef | "at_venue";
  departureBucket: string;
  rideAlongs: readonly Occupant[];
  tier: DriverTier;
  servedWorkload: number;
  standingLegIds: readonly string[];
  householdId: string | null;
  twoCarsOptIn: boolean;
  conditions: LegConditions;
}
export interface SundayMatchScope { tenantId: string; occurrenceId: string; inputVersion: string }
export interface YesSupplySnapshot { scope: SundayMatchScope; yesOffers: readonly DriverOffer[] }
