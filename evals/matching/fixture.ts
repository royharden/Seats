// Fictional Riverside Ward fixtures for the matcher. Places sit on a synthetic grid; the travel
// matrix is a recorded fixture built from that grid (geoapify-shaped, not a live response).
// Sunday 2026-10-11, meeting 11:00 America/Denver: outbound departs in bucket 16Z, return in 18Z.
import { createTravelMatrix, type MatrixEntry, type PlaceRef, type TravelMatrix } from "../../packages/geo/src/index.ts";
import type { DriverOffer, MatchInput, PartyLeg } from "../../packages/matching/src/index.ts";
import { POLICY_V2, acceptedPolicy, type DriverFacts, type Occupant, type Relationships, type Sex, type Vehicle } from "../../packages/policy/src/index.ts";

export const SUNDAY = "2026-10-11";
export const OUT_BUCKET = "2026-10-11T16";
export const RETURN_BUCKET = "2026-10-11T18";
export const VENUE: PlaceRef = { placeId: "riverside-chapel", revision: 1 };

export function bornForAge(age: number): string {
  const date = new Date(Date.UTC(2026 - age, 9, 11));
  date.setUTCDate(date.getUTCDate() - 40);
  return date.toISOString().slice(0, 10);
}

export function person(id: string, sex: Sex | null, age: number | null, extra: Partial<Occupant> = {}): Occupant {
  return {
    id,
    sex,
    birthDate: age === null ? null : bornForAge(age),
    role: "rider",
    inDriverHousehold: false,
    restraint: null,
    seatOccupyingEquipment: 0,
    travelNeeds: [],
    ...extra,
  };
}

export function driver(id: string, sex: Sex, age = 45): DriverFacts {
  return { id, sex, birthDate: bornForAge(age), licenseAttested: true, fullTimeMissionary: false };
}

export function vehicle(id: string, seats: number): Vehicle {
  return { vehicleId: id, declaredSeats: seats, restraintPositions: [], providedRestraints: [], supportedNeeds: [] };
}

export const place = (id: string): PlaceRef => ({ placeId: id, revision: 1 });

export function leg(legId: string, members: Occupant[], at: PlaceRef | null, extra: Partial<PartyLeg> = {}): PartyLeg {
  const [partyId = legId, direction = "outbound"] = legId.split(":");
  return {
    legId,
    partyId,
    requestId: `req-${partyId}`,
    direction: direction === "return" ? "return" : "outbound",
    members,
    place: at,
    required: true,
    speakerFlag: false,
    ...extra,
  };
}

export function offer(offerId: string, who: DriverFacts, car: Vehicle, origin: PlaceRef, extra: Partial<DriverOffer> = {}): DriverOffer {
  const direction = extra.direction ?? "outbound";
  return {
    offerId,
    driver: who,
    vehicle: car,
    direction,
    origin,
    departureBucket: direction === "outbound" ? OUT_BUCKET : RETURN_BUCKET,
    rideAlongs: [],
    tier: "ready",
    servedWorkload: 0,
    standingLegIds: [],
    householdId: null,
    twoCarsOptIn: false,
    conditions: { directionMatches: true, withinTimeWindow: true, driverAvailable: true, vehicleAvailable: true, membershipActive: true, requiredFacts: [] },
    ...extra,
  };
}

// Recorded-fixture matrix from explicit minutes: [from, to, minutes] in both buckets unless noted.
// Per-cell overrides, keyed "from>to": `stale` cells' recorded freshness expired before the solve;
// `onlyBucket` cells are recorded for that one departure hour only.
export function matrixFrom(
  cells: readonly [string, string, number][],
  buckets: readonly string[] = [OUT_BUCKET, RETURN_BUCKET],
  overrides: { stale?: readonly string[]; onlyBucket?: Readonly<Record<string, string>> } = {},
): TravelMatrix {
  const entries: MatrixEntry[] = [];
  for (const [from, to, minutes] of cells) {
    const expired = (overrides.stale ?? []).includes(`${from}>${to}`);
    const only = overrides.onlyBucket?.[`${from}>${to}`];
    for (const bucket of only ? [only] : buckets) {
      entries.push({
        from: place(from),
        to: place(to),
        profile: "drive",
        departureBucket: bucket,
        result: {
          provider: "geoapify",
          product_version: "recorded-fixture-1",
          coordinate_revision: 1,
          profile: "drive",
          departure_bucket: bucket,
          generated_at: "2026-10-10T12:00:00Z",
          freshness_expires_at: expired ? "2026-10-10T17:00:00Z" : "2026-10-17T12:00:00Z",
          storage_policy_id: "geoapify-cache-fixture",
          persistence_allowed: true,
          attribution: "recorded fixture, fictional, not a live provider response",
          result: { seconds: minutes * 60, measured: true },
        },
      });
    }
  }
  return createTravelMatrix(entries, { now: "2026-10-10T18:00:00Z", provider: "geoapify", profile: "drive" });
}

export function baseInput(legs: PartyLeg[], offers: DriverOffer[], matrix: TravelMatrix, extra: Partial<MatchInput> = {}, relationships: Partial<Relationships> = {}): MatchInput {
  return {
    inputVersion: "fixture-r1",
    occurrenceDate: SUNDAY,
    venue: VENUE,
    policy: acceptedPolicy(POLICY_V2, { actor: "roy-site-admin", acceptedAt: "2026-10-09T20:00:00Z" }),
    relationships: { guardianLinks: [], spouses: [], blocks: [], ...relationships },
    legs,
    offers,
    matrix,
    notified: [],
    detourThresholdMinutes: 35,
    maxPartiesPerRoute: 3,
    enumerationBudget: 200_000,
    computeBudgetMs: 5_000,
    seed: 11,
    ...extra,
  };
}

// Seeded generator for the stated planning fixture: 18 parties (34-52 people), each with an
// outbound and a return leg, and an independently declared vehicle supply.
export function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface GeneratedWard {
  input: MatchInput;
  people: number;
  parties: number;
  // The recorded-fixture matrix cells, for corpus digests.
  cells: [string, string, number][];
}

export function generateWard(seed: number, options: { parties?: number; outboundOffers?: number; returnOffers?: number } = {}): GeneratedWard {
  const random = seeded(seed);
  const pick = (low: number, high: number) => low + Math.floor(random() * (high - low + 1));
  const sexOf = (): Sex => (random() < 0.5 ? "male" : "female");
  const partyCount = options.parties ?? 18;
  const coords = new Map<string, [number, number]>([[VENUE.placeId, [5, 5]]]);
  const legs: PartyLeg[] = [];
  const guardianLinks: Relationships["guardianLinks"][number][] = [];
  let people = 0;
  for (let index = 0; index < partyCount; index += 1) {
    const partyId = `party-${String(index + 1).padStart(2, "0")}`;
    const at = place(`home-${partyId}`);
    coords.set(at.placeId, [pick(0, 10), pick(0, 10)]);
    const kind = index % 6;
    const members: Occupant[] = [];
    if (kind <= 1) {
      // Family: one or two adults with one to three children.
      const adults = pick(1, 2);
      const first = sexOf();
      for (let a = 0; a < adults; a += 1) members.push(person(`${partyId}-adult-${a + 1}`, a === 0 ? first : first === "male" ? "female" : "male", pick(30, 50)));
      for (let c = 0; c < pick(1, 3); c += 1) {
        const child = person(`${partyId}-child-${c + 1}`, sexOf(), pick(4, 17));
        members.push(child);
        guardianLinks.push({ adultId: members[0]!.id, minorId: child.id, active: true });
      }
    } else if (kind === 2) {
      members.push(person(`${partyId}-woman`, "female", pick(20, 85)));
    } else if (kind === 3) {
      members.push(person(`${partyId}-man`, "male", pick(20, 85)));
    } else if (kind === 4) {
      members.push(person(`${partyId}-husband`, "male", pick(60, 85)), person(`${partyId}-wife`, "female", pick(60, 85)));
    } else {
      // Two siblings 13+ travelling together.
      const sex = sexOf();
      for (let s = 0; s < 2; s += 1) {
        const youth = person(`${partyId}-youth-${s + 1}`, sex, pick(13, 17));
        members.push(youth);
      }
    }
    people += members.length;
    legs.push(leg(`${partyId}:outbound`, members, at), leg(`${partyId}:return`, members, at));
  }
  const offers: DriverOffer[] = [];
  const makeOffers = (count: number, direction: "outbound" | "return") => {
    for (let index = 0; index < count; index += 1) {
      const id = `${direction === "outbound" ? "out" : "ret"}-${String(index + 1).padStart(2, "0")}`;
      const sex: Sex = index % 3 === 2 ? "female" : "male";
      const home = place(`driver-home-${index + 1}`);
      coords.set(home.placeId, [pick(0, 10), pick(0, 10)]);
      offers.push(
        offer(id, driver(`driver-${index + 1}`, sex), vehicle(`car-${index + 1}`, index % 4 === 0 ? 7 : 5), home, {
          direction,
          tier: index === 0 ? "emergency" : index % 5 === 1 ? "ask_others_first" : "ready",
          servedWorkload: index % 4,
        }),
      );
    }
  };
  makeOffers(options.outboundOffers ?? 10, "outbound");
  makeOffers(options.returnOffers ?? 9, "return");
  const cells: [string, string, number][] = [];
  for (const [from, [fx, fy]] of coords) {
    for (const [to, [tx, ty]] of coords) {
      if (from === to) continue;
      cells.push([from, to, 2 + Math.ceil(2.5 * (Math.abs(fx - tx) + Math.abs(fy - ty))) + (from < to ? 0 : 1)]);
    }
  }
  return {
    input: baseInput(legs, offers, matrixFrom(cells), { seed }, { guardianLinks }),
    people,
    parties: partyCount,
    cells,
  };
}
