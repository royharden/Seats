// Deterministic TypeScript matcher (ADR-0004): validated route candidates, constrained-first
// greedy, seeded local search, ADR-0004 lexicographic objective, honest unmet reasons, and a
// brute-force oracle for small cases. Pure: no I/O, no live map or model calls.
export { buildCandidate, enumerateCandidates, setKey } from "./candidates.ts";
export type { CandidatePool } from "./candidates.ts";
export { OBJECTIVE_KEYS, better, compareVectors, objectiveVector, planKey } from "./objective.ts";
export { ORACLE_MAX_PLANS, exhaustiveBest } from "./oracle.ts";
export { PLACEHOLDER_INPUT_PRODUCERS, validateMatchInput } from "./placeholders.ts";
export { DEFAULT_EVALUATION_BUDGET, DEFAULT_RESTARTS, compatible, intervalsOverlap, parsedCommitment, publishable, resourceConflict, seededRandom, solve, solveWithPool, summarize } from "./solve.ts";
export type { SolveOptions } from "./solve.ts";
export type {
  Assignment,
  CandidateStatus,
  Direction,
  DriverOffer,
  DriverTier,
  MatchInput,
  MatchResult,
  NotifiedPairing,
  PartyLeg,
  RouteCandidate,
  UnmetLeg,
  UnmetReason,
} from "./types.ts";
