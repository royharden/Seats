import type { PlaceRef, TravelMatrix } from "../../geo/src/index.ts";
import type { AcceptedPolicy, DriverFacts, LegConditions, Occupant, Relationships, Vehicle } from "../../policy/src/index.ts";

export type Direction = "outbound" | "return";
export type DriverTier = "ready" | "ask_others_first" | "emergency";

// One required party-leg identity. The party is indivisible: its members ride together or not at
// all, and only a new request from a household adult splits it (BL-029.G4).
export interface PartyLeg {
  legId: string;
  partyId: string;
  requestId: string;
  direction: Direction;
  members: readonly Occupant[];
  // Pickup (outbound) or drop-off (return). null: no routable place (area-only, unconfirmed or
  // unresolved address); the leg goes to leaders, never to a placeholder point.
  place: PlaceRef | null;
  required: boolean;
  speakerFlag: boolean;
}

export interface DriverOffer {
  offerId: string;
  driver: DriverFacts;
  vehicle: Vehicle;
  direction: Direction;
  // Outbound: where the driver starts. Return: where the driver ends. Already at the venue for
  // an outbound offer means no outbound pickups are possible.
  origin: PlaceRef | "at_venue";
  departureBucket: string;
  /** Half-open resource interval [from, to). Absent or null: this offer has no checked
   * interval, so a time overlap cannot be proved and must not be invented. */
  commitmentWindow?: { from: string; to: string } | null;
  // Named ride-alongs travel the whole leg and consume seats first.
  rideAlongs: readonly Occupant[];
  tier: DriverTier;
  servedWorkload: number;
  standingLegIds: readonly string[];
  householdId: string | null;
  twoCarsOptIn: boolean;
  conditions: LegConditions;
}

export interface NotifiedPairing {
  legId: string;
  offerId: string;
  // Notified pickup offset in minutes from the driver's departure, when a ready window was sent.
  pickupOffsetMinutes: number | null;
}

export interface MatchInput {
  // Revision of every feasibility input (requests, offers, roster, blocks, policy, config). A
  // result is publishable only against the same revision.
  inputVersion: string;
  occurrenceDate: string;
  venue: PlaceRef;
  policy: AcceptedPolicy | null;
  relationships: Relationships;
  legs: readonly PartyLeg[];
  offers: readonly DriverOffer[];
  matrix: TravelMatrix;
  notified: readonly NotifiedPairing[];
  detourThresholdMinutes: number;
  maxPartiesPerRoute: number;
  enumerationBudget: number;
  computeBudgetMs: number;
  seed: number;
  now?: () => number;
}

/** Current hard validation needs actual route facts only; it does not consume
 * solver objective/history/budget fields and must not fabricate those values. */
export type RouteValidationContext = Pick<MatchInput,"occurrenceDate"|"policy"|"relationships">;
export type RouteValidationInput = RouteValidationContext & Pick<MatchInput,"venue"|"matrix"|"detourThresholdMinutes">;
/** Published-route hard validation does not read solver tier/history/standing
 * preferences. Require only actual selected route/driver/vehicle facts. */
export type CurrentRouteOffer = Pick<DriverOffer,"offerId"|"driver"|"vehicle"|"direction"|"origin"|"departureBucket"|"rideAlongs"|"householdId"|"conditions">;
export type CurrentRouteInput = RouteValidationInput & Pick<MatchInput,"inputVersion"|"legs"> & {offers:readonly CurrentRouteOffer[]};

export type CandidateStatus = "feasible" | "policy_denied" | "missing_fact" | "route_unknown" | "long_detour_confirm";

export interface RouteCandidate {
  candidateId: string;
  offerId: string;
  driverId: string;
  direction: Direction;
  legIds: readonly string[];
  status: CandidateStatus;
  denialDimensions: readonly string[];
  totalMinutes: number | null;
  baselineMinutes: number | null;
  addedMinutes: number | null;
  // Minutes from departure at which each party is picked up (outbound) or dropped (return).
  stopOffsets: readonly (number | null)[];
  timingQuality: "exact" | "different_hour" | "stale" | "unknown";
}

export type UnmetReason =
  | "no_routable_place"
  | "no_offer_in_direction"
  | "route_uncertain"
  | "long_detour_confirm"
  | "missing_fact"
  | "no_seat"
  | "no_compatible_seat"
  | "policy_denied"
  | "conflict_not_selected"
  | "truncated_budget";

export interface UnmetLeg {
  legId: string;
  // truncated_budget: the leg was not decided. A leg set that could carry it was never evaluated
  // (candidate budget or deadline), or the wall clock stopped the search while a feasible route for
  // it existed. Only legs whose every leg set was evaluated and refused get a refusal reason.
  reason: UnmetReason;
  // with_leaders: a person must act (call, confirm a detour, fix a fact, look at an undecided leg).
  // automatic: the leg is honestly uncovered this run.
  owner: "with_leaders" | "automatic";
}

export interface Assignment {
  offerId: string;
  driverId: string;
  candidateId: string;
  legIds: readonly string[];
  addedMinutes: number;
  stops: number;
  stopOffsets: readonly (number | null)[];
  timingQuality: RouteCandidate["timingQuality"];
}

export interface MatchResult {
  inputVersion: string;
  assignments: Assignment[];
  coveredLegIds: string[];
  unmet: UnmetLeg[];
  requests: { requestId: string; status: "complete" | "partial" | "uncovered" }[];
  objective: number[];
  truncation: { enumerated: number; budget: number; truncated: boolean; omittedLegSets: number; cut: "candidate_budget" | "deadline" | null };
  timedOut: boolean;
  // Explicit budget-exhausted result. null: the run finished inside its deterministic budgets, so
  // the plan depends only on input and seed. "candidate_budget": the deterministic candidate count
  // cut enumeration (still load-independent). "deadline": the wall-clock safety net stopped
  // enumeration or search, so this plan may differ from an unloaded run's; undecided legs say so.
  budgetExhausted: "candidate_budget" | "deadline" | null;
  // evaluations/evaluationBudgetSpent describe the deterministic work budget; timedOut (above) is
  // the wall-clock safety net, the only path whose result can depend on machine load.
  stats: { candidates: number; feasible: number; localSearchMoves: number; evaluations: number; evaluationBudgetSpent: boolean; elapsedMs: number };
}

export type { PlaceRef, TravelMatrix };
