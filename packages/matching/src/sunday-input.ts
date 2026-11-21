/**
 * PROVISIONAL Sunday read ports: WP-04 supplies currently confirmed indivisible legs;
 * WP-03 supplies current dated YES offers; WP-02 supplies their canonical person facts.
 * Context supplies the authoritative occurrence input_version, relationships, accepted
 * policy, settings and injected matrix. No producer is queried by this pure assembler.
 *
 * Matching stamps are consistency assertions, not authentication. Real readers still owe
 * transactional scope/membership/confirmation/cancellation/STOP checks and publication
 * must recheck current revisions. This adapter invents no facts, routes or policy.
 */
import { validateMatchInput } from "./placeholders.ts";
import type { DriverOffer, MatchInput, PartyLeg } from "./types.ts";

export interface SundayMatchScope {
  tenantId: string;
  occurrenceId: string;
  inputVersion: MatchInput["inputVersion"];
}

export interface ConfirmedDemandSnapshot {
  scope: SundayMatchScope;
  confirmedLegs: readonly PartyLeg[];
}

export interface YesSupplySnapshot {
  scope: SundayMatchScope;
  yesOffers: readonly DriverOffer[];
}

export interface SundayContextSnapshot {
  scope: SundayMatchScope;
  values: Omit<MatchInput, "legs" | "offers" | "inputVersion">;
}

export type SundayInputResult =
  | { ok: true; input: MatchInput }
  | { ok: false; reason: "invalid_scope" | "scope_mismatch" | "stale_snapshot" | "missing_context" | "invalid_input" };

function validScope(scope: SundayMatchScope | undefined): scope is SundayMatchScope {
  return scope != null && [scope.tenantId, scope.occurrenceId, scope.inputVersion]
    .every((value) => typeof value === "string" && value.trim().length > 0);
}

export function buildSundayMatchInput(
  expected: SundayMatchScope,
  demand: ConfirmedDemandSnapshot,
  supply: YesSupplySnapshot,
  context: SundayContextSnapshot,
): SundayInputResult {
  if (!validScope(expected)) return { ok: false, reason: "invalid_scope" };
  for (const scope of [demand?.scope, supply?.scope, context?.scope]) {
    if (!validScope(scope)) return { ok: false, reason: "invalid_scope" };
    if (scope.tenantId !== expected.tenantId || scope.occurrenceId !== expected.occurrenceId) {
      return { ok: false, reason: "scope_mismatch" };
    }
    if (scope.inputVersion !== expected.inputVersion) return { ok: false, reason: "stale_snapshot" };
  }
  const values = context.values;
  if (!values?.policy || !values.matrix || typeof values.matrix.lookup !== "function"
    || !values.venue || !values.relationships) return { ok: false, reason: "missing_context" };
  try {
    if (!Array.isArray(demand.confirmedLegs) || !Array.isArray(supply.yesOffers)
      || !Array.isArray(values.notified) || !Array.isArray(values.relationships.guardianLinks)
      || !Array.isArray(values.relationships.spouses) || !Array.isArray(values.relationships.blocks)
      || typeof values.occurrenceDate !== "string" || values.occurrenceDate.trim() === ""
      || typeof values.venue.placeId !== "string" || values.venue.placeId.trim() === ""
      || !Number.isInteger(values.venue.revision) || values.venue.revision < 0
      || !Number.isFinite(values.detourThresholdMinutes) || values.detourThresholdMinutes <= 0
      || !Number.isInteger(values.maxPartiesPerRoute) || values.maxPartiesPerRoute < 1
      || !Number.isInteger(values.enumerationBudget) || values.enumerationBudget < 0
      || !Number.isFinite(values.computeBudgetMs) || values.computeBudgetMs < 0
      || !Number.isFinite(values.seed) || (values.now !== undefined && typeof values.now !== "function")
      || !values.policy.content || typeof values.policy.digest !== "string" || values.policy.digest === "") {
      return { ok: false, reason: "invalid_input" };
    }
    // Explicit fields prevent extra wrapper properties from becoming matcher inputs.
    const input: MatchInput = {
      inputVersion: expected.inputVersion,
      occurrenceDate: values.occurrenceDate,
      venue: values.venue,
      policy: values.policy,
      relationships: values.relationships,
      legs: demand.confirmedLegs,
      offers: supply.yesOffers,
      matrix: values.matrix,
      notified: values.notified,
      detourThresholdMinutes: values.detourThresholdMinutes,
      maxPartiesPerRoute: values.maxPartiesPerRoute,
      enumerationBudget: values.enumerationBudget,
      computeBudgetMs: values.computeBudgetMs,
      seed: values.seed,
      ...(values.now === undefined ? {} : { now: values.now }),
    };
    validateMatchInput(input);
    return { ok: true, input };
  } catch {
    // Never echo person/offer identifiers or upstream validation exception text.
    return { ok: false, reason: "invalid_input" };
  }
}
