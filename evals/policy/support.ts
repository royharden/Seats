// Fixture builders for the successor-2 oracle. Fixture: Sunday 2026-10-11, Riverside Ward;
// Daniel (man) and Grace (woman) drive (BL-028 conditions). All people are fictional.
import {
  POLICY_V2,
  acceptedPolicy,
  evaluateRoute,
  type Decision,
  type DriverFacts,
  type Occupant,
  type OccupantRole,
  type RouteInput,
  type SegmentContext,
  type Sex,
  type Vehicle,
} from "../../packages/policy/src/index.ts";

export const SUNDAY = "2026-10-11";

// A birth date that makes the person exactly `age` on `onDate`, with the birthday well away from it.
export function bornForAge(age: number, onDate = SUNDAY): string {
  const [y, m, d] = onDate.split("-").map(Number) as [number, number, number];
  const date = new Date(Date.UTC(y - age, m - 1, d));
  date.setUTCDate(date.getUTCDate() - 40);
  return date.toISOString().slice(0, 10);
}

// A birth date whose birthday falls exactly on `onDate`, turning `age` that day.
export function birthdayOn(age: number, onDate = SUNDAY): string {
  const [y, m, d] = onDate.split("-");
  return `${Number(y) - age}-${m}-${d}`;
}

export interface Spec {
  id: string;
  sex: Sex | null;
  age: number | null;
  role?: OccupantRole;
  household?: boolean;
  birthDate?: string;
}

export function occupant(spec: Spec): Occupant {
  return {
    id: spec.id,
    sex: spec.sex,
    birthDate: spec.birthDate ?? (spec.age === null ? null : bornForAge(spec.age)),
    role: spec.role ?? "rider",
    inDriverHousehold: spec.household ?? false,
    restraint: null,
    seatOccupyingEquipment: 0,
    travelNeeds: [],
  };
}

export const DANIEL: DriverFacts = { id: "daniel", sex: "male", birthDate: "1984-03-02", licenseAttested: true, fullTimeMissionary: false };
export const GRACE: DriverFacts = { id: "grace", sex: "female", birthDate: "1987-06-19", licenseAttested: true, fullTimeMissionary: false };

export const SEVEN_SEATER: Vehicle = {
  vehicleId: "vehicle-daniel-van",
  declaredSeats: 7,
  restraintPositions: [],
  providedRestraints: [],
  supportedNeeds: [],
};

export interface Links {
  ownChildren?: string[];
  spouse?: string;
  parents?: [string, string][];
  blocks?: [string, string][];
}

export function context(driver: DriverFacts, links: Links = {}, overrides: Partial<SegmentContext> = {}): SegmentContext {
  return {
    occurrenceDate: SUNDAY,
    policy: acceptedPolicy(POLICY_V2, { actor: "roy-site-admin", acceptedAt: "2026-10-09T20:00:00Z" }),
    driver,
    vehicle: SEVEN_SEATER,
    relationships: {
      guardianLinks: [
        ...(links.ownChildren ?? []).map((minorId) => ({ adultId: driver.id, minorId, active: true })),
        ...(links.parents ?? []).map(([adultId, minorId]) => ({ adultId, minorId, active: true })),
      ],
      spouses: links.spouse ? [{ aId: driver.id, bId: links.spouse }] : [],
      blocks: (links.blocks ?? []).map(([aId, bId]) => ({ aId, bId })),
    },
    conditions: {
      directionMatches: true,
      withinTimeWindow: true,
      driverAvailable: true,
      vehicleAvailable: true,
      membershipActive: true,
      requiredFacts: [],
    },
    ...overrides,
  };
}

const swapSex = (sex: Sex | null): Sex | null => (sex === "male" ? "female" : sex === "female" ? "male" : null);

export function mirrorSpecs(specs: readonly Spec[]): Spec[] {
  return specs.map((spec) => ({ ...spec, sex: swapSex(spec.sex) }));
}

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  return items.flatMap((item, index) =>
    permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [item, ...rest]),
  );
}

// Every rider/ride-along labelling of the people in a row (the role never changes the rule).
export function labelVariants(specs: readonly Spec[]): Spec[][] {
  const fixed = specs.filter((spec) => spec.role !== undefined);
  const free = specs.filter((spec) => spec.role === undefined);
  const variants: Spec[][] = [];
  for (let mask = 0; mask < 1 << free.length; mask += 1) {
    variants.push([
      ...fixed,
      ...free.map((spec, index) => ({ ...spec, role: (mask & (1 << index) ? "ride_along" : "rider") as OccupantRole })),
    ]);
  }
  return variants;
}

// Outbound: each group boards at its own pickup in the given stop order, then everyone alights at
// the venue. Return: everyone boards at the venue, then each group alights at its own drop-off.
// A ride-along label only changes seat counting, never who is aboard together: label swaps keep
// co-presence identical, as the case table requires. Ride-alongs travelling alone from the
// driver's home are a different journey and are tested as their own segments.
export function legRoute(groups: readonly (readonly Spec[])[], direction: "outbound" | "return"): RouteInput {
  const all = groups.flat();
  const occupants = Object.fromEntries(all.map((spec) => [spec.id, occupant(spec)]));
  const ids = groups.map((group) => group.map((spec) => spec.id));
  if (direction === "outbound") {
    return {
      initialAboard: [],
      stops: [
        ...ids.map((group, index) => ({ stopId: `pickup-${index + 1}`, board: group, alight: [] })),
        { stopId: "venue", board: [], alight: all.map((spec) => spec.id) },
      ],
      occupants,
    };
  }
  return {
    initialAboard: all.map((spec) => spec.id),
    stops: ids.map((group, index) => ({ stopId: `dropoff-${index + 1}`, board: [], alight: group })),
    occupants,
  };
}

export interface Variant {
  label: string;
  decision: Decision;
}

// Run one case row for one driver over every label variant, both directions and every stop order.
export function runRow(
  driver: DriverFacts,
  groups: readonly (readonly Spec[])[],
  links: Links = {},
  overrides: Partial<SegmentContext> = {},
): Variant[] {
  const results: Variant[] = [];
  const ids = groups.map((group) => group.map((spec) => spec.id));
  for (const labelled of labelVariants(groups.flat())) {
    const byId = new Map(labelled.map((spec) => [spec.id, spec]));
    const relabelled = ids.map((group) => group.map((id) => byId.get(id)!));
    for (const order of permutations(relabelled)) {
      for (const direction of ["outbound", "return"] as const) {
        const route = legRoute(order, direction);
        const decision = evaluateRoute(route, context(driver, links, overrides)).overall;
        const roles = labelled.map((spec) => `${spec.id}:${spec.role}`).join(",");
        results.push({ label: `${driver.id} ${direction} order=${order.map((g) => g.map((s) => s.id).join("+")).join(">")} ${roles}`, decision });
      }
    }
  }
  return results;
}

// The same row for Daniel and, sex-mirrored, for Grace (links renamed from Daniel to Grace).
export function runDanielAndGrace(groups: readonly (readonly Spec[])[], links: Links = {}): Variant[] {
  const mirrored = groups.map((group) => mirrorSpecs(group));
  return [...runRow(DANIEL, groups, links), ...runRow(GRACE, mirrored, links)];
}
