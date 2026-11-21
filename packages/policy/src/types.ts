// Policy successor 2 input and result types. Facts are never inferred: an unknown sex, birth
// date, licence attestation or relationship is null and becomes `missing_fact`, never a guess.

export type Sex = "male" | "female";
export type Decision = "allow" | "deny" | "missing_fact";
export type OccupantRole = "rider" | "ride_along";

// Child restraints are distinct kinds: a booster never satisfies an infant seat.
export type RestraintKind = "infant_seat" | "convertible_seat" | "booster_seat";

export interface PersonFacts {
  id: string;
  sex: Sex | null;
  // Local calendar date YYYY-MM-DD. Ages are judged on the occurrence's local service date.
  birthDate: string | null;
}

export interface TravelNeed {
  code: string;
  // false when baseline fields cannot represent or verify the need: the leg stays with a leader.
  representable: boolean;
}

export interface Occupant extends PersonFacts {
  role: OccupantRole;
  // Household membership never establishes a parent link; it only turns a missing link into a
  // missing fact for a minor in the driver's household.
  inDriverHousehold: boolean | null;
  /** Current source-qualified household fact, before a driver is selected.
   * Route composition derives the relative boolean for EACH offer. Missing
   * source/driver household stays unknown, never requester-household inference. */
  householdMembership?: { householdId: string | null; sourceRevision: string };
  restraint: { kind: RestraintKind; suppliedBy: "rider" | "vehicle" } | null;
  // Positions consumed by equipment the occupant brings (rider-supplied equipment still counts).
  seatOccupyingEquipment: number;
  travelNeeds: readonly TravelNeed[];
}

export interface DriverFacts extends PersonFacts {
  licenseAttested: boolean | null;
  fullTimeMissionary: boolean | null;
}

export interface RestraintPosition {
  positionId: string;
  fits: readonly RestraintKind[];
}

export interface Vehicle {
  vehicleId: string;
  // Declared seats including the driver's. null: not declared, a missing fact.
  declaredSeats: number | null;
  // null: positions never declared, which offers no restraint capacity (no default of two).
  restraintPositions: readonly RestraintPosition[] | null;
  // Restraints the vehicle's owner supplies for this leg.
  providedRestraints: readonly RestraintKind[];
  // Travel-need codes this vehicle is declared to support. null: not declared.
  supportedNeeds: readonly string[] | null;
}

export interface GuardianLink {
  adultId: string;
  minorId: string;
  // Active per-adult/per-minor recorded parent or guardian relation (D13).
  active: boolean;
}

export interface Relationships {
  guardianLinks: readonly GuardianLink[];
  // Explicitly recorded adult spouses. Marriage is never inferred from surname or address.
  spouses: readonly { aId: string; bId: string }[];
  // Frozen block endpoints. Results never carry a reason or say which pair is blocked.
  blocks: readonly { aId: string; bId: string }[];
}

export interface PolicyContent {
  policy_id: "seats.ride-together";
  version: number;
  predecessor_digest: string | null;
  minimum_driver_age: number;
  license_attestation_required: boolean;
  missionary_driving: boolean;
  rules: string;
  source_refs: readonly string[];
  source_decision_dates: readonly string[];
}

export interface AcceptedPolicy {
  content: PolicyContent;
  digest: string;
  // Recorded separately from the content and its source dates; null until someone accepts it.
  acceptance: { actor: string; acceptedAt: string } | null;
}

// Independent hard dimensions that the caller establishes for the leg (WP-03/WP-04/WP-10 own the
// facts). null is unknown.
export interface LegConditions {
  directionMatches: boolean;
  withinTimeWindow: boolean | null;
  driverAvailable: boolean | null;
  vehicleAvailable: boolean | null;
  membershipActive: boolean | null;
  requiredFacts: readonly { name: string; known: boolean }[];
}

export interface SegmentContext {
  occurrenceDate: string;
  policy: AcceptedPolicy | null;
  driver: DriverFacts;
  vehicle: Vehicle;
  relationships: Relationships;
  conditions: LegConditions;
}

export interface OccupantFinding {
  id: string;
  decision: Decision;
  reason: string;
}

export interface DimensionResult {
  decision: Decision;
  reasons: string[];
}

export type DimensionName =
  | "accompaniment"
  | "capacity"
  | "restraints"
  | "travel_needs"
  | "blocks"
  | "driver_eligibility"
  | "policy_acceptance"
  | "required_facts"
  | "availability"
  | "direction_time";

export interface SegmentDecision {
  overall: Decision;
  dimensions: Record<DimensionName, DimensionResult>;
  occupants: OccupantFinding[];
}
