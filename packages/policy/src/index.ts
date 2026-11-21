// Pure policy package: successor-2 ride-together rules, capacity, restraints and every other hard
// dimension, per person on every actual segment. No I/O, no clock, no database. A result is a
// coordination check, not screening, insurance, supervision or vehicle certification.
export { ageOn, knownAge } from "./age.ts";
export { alightEarlier, evaluateRoute, routeSegments, withoutPerson } from "./route.ts";
export type { RouteDecision, RouteInput, RouteSegment, RouteStop } from "./route.ts";
export { combine, evaluateSegment } from "./segment.ts";
export type {
  AcceptedPolicy,
  Decision,
  DimensionName,
  DimensionResult,
  DriverFacts,
  GuardianLink,
  LegConditions,
  Occupant,
  OccupantFinding,
  OccupantRole,
  PersonFacts,
  PolicyContent,
  Relationships,
  RestraintKind,
  RestraintPosition,
  SegmentContext,
  SegmentDecision,
  Sex,
  TravelNeed,
  Vehicle,
} from "./types.ts";
export { POLICY_V1, POLICY_V2, acceptedPolicy, policyDigest } from "./version.ts";
