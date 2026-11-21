// Successor-2 segment evaluation. Each non-driving occupant is checked against who is actually
// aboard on this segment; every hard dimension is independent. Unknown facts use three-valued
// logic: an unknown only yields `missing_fact` when it could change the answer, so a known
// prohibition stays a denial and is never relabelled ambiguous. For an occupant's own unknown age
// this is applied one way only: refused at every age is a denial, but an unknown own age never
// yields allow (it stays a missing fact for leaders even when every age would be allowed).
import { knownAge } from "./age.ts";
import { policyDigest } from "./version.ts";
import type {
  Decision,
  DimensionName,
  DimensionResult,
  Occupant,
  OccupantFinding,
  RestraintKind,
  SegmentContext,
  SegmentDecision,
} from "./types.ts";

type Tri = boolean | null;

function anyTrue(values: readonly Tri[]): Tri {
  if (values.some((value) => value === true)) return true;
  if (values.some((value) => value === null)) return null;
  return false;
}

function bothTrue(left: Tri, right: Tri): Tri {
  if (left === false || right === false) return false;
  if (left === null || right === null) return null;
  return true;
}

function eitherTrue(left: Tri, right: Tri): Tri {
  return anyTrue([left, right]);
}

function asDecision(condition: Tri): Decision {
  return condition === true ? "allow" : condition === false ? "deny" : "missing_fact";
}

export function combine(parts: readonly Decision[]): Decision {
  if (parts.includes("deny")) return "deny";
  if (parts.includes("missing_fact")) return "missing_fact";
  return "allow";
}

function atLeast(age: number | null, years: number): Tri {
  return age === null ? null : age >= years;
}

type OwnChild = "yes" | "no" | "household_unlinked" | "household_unknown" | "linked_age_unknown";

// D13: a recorded active parent/guardian link from the driver, judged on the occurrence date.
// Relation-based minor rights end at 18. A minor in the driver's household with no link is a
// missing fact; one outside it with no link is simply unrelated.
function ownChildOfDriver(person: Occupant, context: SegmentContext): OwnChild {
  const age = knownAge(person.birthDate, context.occurrenceDate);
  const linked = context.relationships.guardianLinks.some(
    (link) => link.active && link.adultId === context.driver.id && link.minorId === person.id,
  );
  if (linked) {
    if (age === null) return "linked_age_unknown";
    return age < 18 ? "yes" : "no";
  }
  if (person.inDriverHousehold!==true && person.inDriverHousehold!==false && (age===null || age<18)) return "household_unknown";
  if (person.inDriverHousehold===true && (age===null || age<18)) return "household_unlinked";
  return "no";
}

function spouseOfDriver(person: Occupant, context: SegmentContext): boolean {
  return context.relationships.spouses.some(
    (pair) =>
      (pair.aId === context.driver.id && pair.bId === person.id) ||
      (pair.bId === context.driver.id && pair.aId === person.id),
  );
}

// Passenger composition over riders and ride-alongs (never the driver): a mixed group, two or more
// of the driver's sex, or three or more of the opposite sex.
function composition(aboard: readonly Occupant[], context: SegmentContext): Tri {
  const driverSex = context.driver.sex;
  if (driverSex === null || aboard.some((person) => person.sex === null)) return null;
  const same = aboard.filter((person) => person.sex === driverSex).length;
  const opposite = aboard.length - same;
  if (same > 0 && opposite > 0) return true;
  if (opposite === 0) return same >= 2;
  return opposite >= 3;
}

// One age from each class the rules below distinguish by the occupant's own age: under 9, 9-12,
// 13-17 and adult. A new own-age threshold must add its class here.
const AGE_CLASSES = [5, 10, 15, 30] as const;

function evaluateOccupant(person: Occupant, aboard: readonly Occupant[], context: SegmentContext): OccupantFinding {
  const age = knownAge(person.birthDate, context.occurrenceDate);
  const own = ownChildOfDriver(person, context);
  if (own === "yes") return { id: person.id, decision: "allow", reason: "own_child_with_parent" };
  if (own === "household_unknown") return { id:person.id,decision:"missing_fact",reason:"current_driver_household_unknown" };
  if (own === "household_unlinked") {
    return { id: person.id, decision: "missing_fact", reason: "household_minor_without_parent_record" };
  }
  if (own === "linked_age_unknown") return { id: person.id, decision: "missing_fact", reason: "linked_child_age_unknown" };
  if (person.sex === null) return { id: person.id, decision: "missing_fact", reason: "occupant_age_or_sex_unknown" };
  if (age === null) {
    // Not the driver's child (checked above), so only the age-class rules remain. If every class
    // is refused, the clause decides without the age: a known denial, not a fact to chase.
    const findings = AGE_CLASSES.map((assumed) => evaluateWithAge(person, assumed, aboard, context));
    if (findings.every((finding) => finding.decision === "deny")) return { id: person.id, decision: "deny", reason: "refused_at_every_age" };
    return { id: person.id, decision: "missing_fact", reason: "occupant_age_or_sex_unknown" };
  }
  return evaluateWithAge(person, age, aboard, context);
}

// The rules for an occupant who is not the driver's child, with a known sex and a given age.
function evaluateWithAge(person: Occupant, age: number, aboard: readonly Occupant[], context: SegmentContext): OccupantFinding {
  const date = context.occurrenceDate;
  if (age >= 18 && spouseOfDriver(person, context)) {
    return { id: person.id, decision: "allow", reason: "explicit_adult_spouse" };
  }
  const others = aboard.filter((other) => other.id !== person.id);
  const ages = others.map((other) => knownAge(other.birthDate, date));

  if (age >= 18) {
    if (context.driver.sex === null) return { id: person.id, decision: "missing_fact", reason: "driver_sex_unknown" };
    if (person.sex === context.driver.sex) return { id: person.id, decision: "allow", reason: "same_sex_adult" };
    // Another occupant 13+ besides the driver and this adult; an under-13 never supplies it.
    const supported = anyTrue(ages.map((value) => atLeast(value, 13)));
    return {
      id: person.id,
      decision: asDecision(supported),
      reason: supported === true ? "opposite_sex_adult_with_13_plus" : supported === false ? "opposite_sex_adult_without_13_plus" : "opposite_sex_adult_support_unknown",
    };
  }

  // Unrelated minor. Another actual adult besides the driver supplies accompaniment; the minor's
  // own parent/guardian aboard is an adult by the recorded link.
  const parentAboard = others.some((other) =>
    context.relationships.guardianLinks.some((link) => link.active && link.adultId === other.id && link.minorId === person.id),
  );
  const adultAboard = eitherTrue(parentAboard, anyTrue(ages.map((value) => atLeast(value, 18))));
  // Without an adult: under 9 is denied; 9-12 needs a non-driver occupant 13+.
  const ageSupport: Tri = age < 9 ? false : age <= 12 ? anyTrue(ages.map((value) => atLeast(value, 13))) : true;
  const ownChildStatuses = others.map((other) => ownChildOfDriver(other, context));
  const ownChildAboard: Tri = ownChildStatuses.includes("yes")
    ? true
    : ownChildStatuses.some((status) => status !== "no")
      ? null
      : false;
  const grouped = eitherTrue(ownChildAboard, composition(aboard, context));
  const allowed = eitherTrue(adultAboard, bothTrue(ageSupport, grouped));
  let reason: string;
  if (adultAboard === true) reason = "minor_with_other_adult";
  else if (allowed === true) reason = ownChildAboard === true && composition(aboard, context) !== true ? "own_child_exception" : "passenger_composition";
  else if (allowed === null) reason = "minor_support_unknown";
  else if (age < 9) reason = "under_9_without_parent_or_adult";
  else if (ageSupport === false) reason = "age_9_to_12_without_13_plus";
  else reason = "composition_not_permitted";
  return { id: person.id, decision: asDecision(allowed), reason };
}

function dimension(decision: Decision, ...reasons: string[]): DimensionResult {
  return { decision, reasons: decision === "allow" ? [] : reasons };
}

function capacity(aboard: readonly Occupant[], context: SegmentContext): DimensionResult {
  const seats = context.vehicle.declaredSeats;
  if (seats === null) return dimension("missing_fact", "vehicle_seats_undeclared");
  const rideAlongs = aboard.filter((person) => person.role === "ride_along").length;
  const riders = aboard.filter((person) => person.role === "rider").length;
  const equipment = aboard.reduce((sum, person) => sum + person.seatOccupyingEquipment, 0);
  const available = seats - 1 - rideAlongs - equipment;
  return dimension(riders <= available ? "allow" : "deny", "no_seat");
}

// Assign each occupant needing a restraint to a distinct declared position that fits its kind.
function matchPositions(needs: readonly RestraintKind[], fits: readonly (readonly RestraintKind[])[]): boolean {
  const owner: (number | null)[] = fits.map(() => null);
  const tryAssign = (need: number, seen: boolean[]): boolean => {
    for (let position = 0; position < fits.length; position += 1) {
      const kinds = fits[position];
      if (!kinds || !kinds.includes(needs[need]!) || seen[position]) continue;
      seen[position] = true;
      const holder = owner[position];
      if (holder === null || holder === undefined || tryAssign(holder, seen)) {
        owner[position] = need;
        return true;
      }
    }
    return false;
  };
  return needs.every((_, index) => tryAssign(index, fits.map(() => false)));
}

function restraints(aboard: readonly Occupant[], context: SegmentContext): DimensionResult {
  const needing = aboard.filter((person) => person.restraint !== null);
  if (needing.length === 0) return dimension("allow");
  const positions = context.vehicle.restraintPositions;
  if (positions === null) return dimension("deny", "restraint_positions_undeclared");
  const kinds = needing.map((person) => person.restraint!.kind);
  if (!matchPositions(kinds, positions.map((position) => position.fits))) {
    return dimension("deny", "no_compatible_restraint_position");
  }
  const provided = [...context.vehicle.providedRestraints];
  for (const person of needing) {
    if (person.restraint!.suppliedBy !== "vehicle") continue;
    const index = provided.indexOf(person.restraint!.kind);
    if (index < 0) return dimension("deny", "vehicle_restraint_not_provided");
    provided.splice(index, 1);
  }
  return dimension("allow");
}

function travelNeeds(aboard: readonly Occupant[], context: SegmentContext): DimensionResult {
  const decisions: Decision[] = [];
  const reasons = new Set<string>();
  for (const person of aboard) {
    for (const need of person.travelNeeds) {
      if (!need.representable) {
        decisions.push("missing_fact");
        reasons.add("travel_need_needs_leader");
      } else if (context.vehicle.supportedNeeds === null) {
        decisions.push("missing_fact");
        reasons.add("vehicle_support_undeclared");
      } else if (!context.vehicle.supportedNeeds.includes(need.code)) {
        decisions.push("deny");
        reasons.add("travel_need_unsupported");
      }
    }
  }
  return dimension(combine(decisions), ...reasons);
}

function blocks(aboard: readonly Occupant[], context: SegmentContext): DimensionResult {
  const present = new Set([context.driver.id, ...aboard.map((person) => person.id)]);
  const blocked = context.relationships.blocks.some((pair) => present.has(pair.aId) && present.has(pair.bId));
  // Neutral wording only: never which pair, never why.
  return dimension(blocked ? "deny" : "allow", "pairing_unavailable");
}

function driverEligibility(context: SegmentContext): DimensionResult {
  const policy = context.policy?.content;
  if (!policy) return dimension("missing_fact", "policy_not_accepted");
  const driver = context.driver;
  const decisions: Decision[] = [];
  const reasons: string[] = [];
  const age = knownAge(driver.birthDate, context.occurrenceDate);
  if (age === null) {
    decisions.push("missing_fact");
    reasons.push("driver_age_unknown");
  } else if (age < policy.minimum_driver_age) {
    decisions.push("deny");
    reasons.push("driver_under_minimum_age");
  }
  if (policy.license_attestation_required) {
    if (driver.licenseAttested === null) {
      decisions.push("missing_fact");
      reasons.push("licence_attestation_unknown");
    } else if (!driver.licenseAttested) {
      decisions.push("deny");
      reasons.push("licence_not_attested");
    }
  }
  if (!policy.missionary_driving) {
    if (driver.fullTimeMissionary === null) {
      decisions.push("missing_fact");
      reasons.push("missionary_status_unknown");
    } else if (driver.fullTimeMissionary) {
      decisions.push("deny");
      reasons.push("full_time_missionary_does_not_drive");
    }
  }
  if (driver.sex === null) {
    decisions.push("missing_fact");
    reasons.push("driver_sex_unknown");
  }
  return { decision: combine(decisions), reasons };
}

// The content digest is recomputed once per accepted-policy object, not once per segment.
const verifiedDigests = new WeakMap<object, string>();

function contentDigest(content: SegmentContext["policy"] & object): string {
  let digest = verifiedDigests.get(content.content);
  if (digest === undefined) {
    digest = policyDigest(content.content);
    verifiedDigests.set(content.content, digest);
  }
  return digest;
}

function policyAcceptance(context: SegmentContext): DimensionResult {
  const policy = context.policy;
  if (!policy || !policy.acceptance) return dimension("missing_fact", "policy_not_accepted");
  if (contentDigest(policy) !== policy.digest) return dimension("deny", "policy_digest_mismatch");
  if (policy.content.version < 2) return dimension("deny", "superseded_policy_version");
  return dimension("allow");
}

function requiredFacts(context: SegmentContext): DimensionResult {
  const missing = context.conditions.requiredFacts.filter((fact) => !fact.known).map((fact) => `missing:${fact.name}`);
  return dimension(missing.length > 0 ? "missing_fact" : "allow", ...missing);
}

function triDimension(values: readonly [Tri, string][]): DimensionResult {
  const decisions: Decision[] = [];
  const reasons: string[] = [];
  for (const [value, reason] of values) {
    if (value === true) continue;
    decisions.push(value === false ? "deny" : "missing_fact");
    reasons.push(value === false ? reason : `${reason}_unknown`);
  }
  return { decision: combine(decisions), reasons };
}

export function evaluateSegment(aboard: readonly Occupant[], context: SegmentContext): SegmentDecision {
  const ids = aboard.map((person) => person.id);
  if (new Set(ids).size !== ids.length) {
    throw new Error("an occupant appears twice on one segment");
  }
  if (ids.includes(context.driver.id)) {
    throw new Error("the driver is not an occupant");
  }
  const occupants = aboard.map((person) => evaluateOccupant(person, aboard, context));
  const conditions = context.conditions;
  const dimensions: Record<DimensionName, DimensionResult> = {
    accompaniment: {
      decision: combine(occupants.map((finding) => finding.decision)),
      reasons: occupants.filter((finding) => finding.decision !== "allow").map((finding) => `${finding.id}:${finding.reason}`),
    },
    capacity: capacity(aboard, context),
    restraints: restraints(aboard, context),
    travel_needs: travelNeeds(aboard, context),
    blocks: blocks(aboard, context),
    driver_eligibility: driverEligibility(context),
    policy_acceptance: policyAcceptance(context),
    required_facts: requiredFacts(context),
    availability: triDimension([
      [conditions.driverAvailable, "driver_unavailable"],
      [conditions.vehicleAvailable, "vehicle_unavailable"],
      [conditions.membershipActive, "membership_inactive"],
    ]),
    direction_time: triDimension([
      [conditions.directionMatches, "direction_mismatch"],
      [conditions.withinTimeWindow, "outside_time_window"],
    ]),
  };
  return {
    overall: combine(Object.values(dimensions).map((entry) => entry.decision)),
    dimensions,
    occupants,
  };
}
