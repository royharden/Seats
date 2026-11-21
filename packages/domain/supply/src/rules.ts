/** Pure supply rules for BL-012, BL-013 and BL-014. No I/O; the store calls these. */

import type { PersonFacts, RestraintNeed } from "./placeholders.ts";
import { assertIsoDate } from "../../people/src/dates.ts";

export type Leg = "outbound" | "return";
export const LEGS: readonly Leg[] = ["outbound", "return"];

export type Tier = "every_week" | "every_week_with_breaks" | "ask_others_first" | "emergencies_only";

/** The four fixed labels (term.tiers). */
export const TIER_LABELS: Readonly<Record<Tier, string>> = {
  every_week: "Every week",
  every_week_with_breaks: "Every week, with breaks",
  ask_others_first: "Ask others first",
  emergencies_only: "Emergencies only",
};

export type Volunteering = "driving" | "not_ready" | "not_volunteering";

export interface DriverSetup {
  personId: string;
  volunteering: Volunteering;
  licenseAttested: boolean;
  tier: Tier | null;
  restSwitch: boolean;
  drivingVehicleId: string | null;
  /** Saved defaults echoed when a YES names no limits (BL-018 A3). */
  defaultStartPoint: string | null;
  defaultEarliestLeave: string | null;
}

export interface VehicleRecord {
  vehicleId: string;
  householdId: string;
  declaredBy: string;
  label: string;
  seatCount: number;
  /** null is "not declared", never 0 (BL-013 A3). */
  restraintPositions: number | null;
  retired: boolean;
  /** Physical-fact revision (review note Q2). */
  revision: number;
}

/** Whole years on the given ISO date. */
export function ageOn(birthDate: string, onDate: string): number {
  const [by, bm, bd] = birthDate.split("-").map(Number);
  const [y, m, d] = onDate.split("-").map(Number);
  if (by === undefined || bm === undefined || bd === undefined || y === undefined || m === undefined || d === undefined) {
    throw new Error(`invalid date: ${birthDate} or ${onDate}`);
  }
  let years = y - by;
  if (m < bm || (m === bm && d < bd)) years -= 1;
  return years;
}

export type Ineligibility = "full_time_missionary" | "missing_date" | "under_18" | "license_not_attested" | "not_volunteering";

/** Screen text for an offer that cannot be used (BL-012 A3). Names no reason beyond the rule. */
export const INELIGIBILITY_TEXT: Readonly<Record<Ineligibility, string>> = {
  full_time_missionary: "Full-time missionaries do not drive. No offer was saved.",
  missing_date: "A valid birth date and occurrence date are needed to confirm driver age. No offer was saved.",
  under_18: "Drivers are 18 or older. No offer was saved.",
  license_not_attested: "The license attestation is still open. No offer was saved.",
  not_volunteering: "You are not set up to drive. No offer was saved.",
};

/** policy.driver_eligibility: 18 or older on that Sunday, license tick, not a full-time missionary. */
export function driverIneligibility(facts: PersonFacts, setup: DriverSetup | null, sunday: string): Ineligibility[] {
  const found: Ineligibility[] = [];
  if (facts.fullTimeMissionary) found.push("full_time_missionary");
  let age: number | null = null;
  try {
    assertIsoDate(facts.birthDate);
    assertIsoDate(sunday);
    age = ageOn(facts.birthDate, sunday);
  } catch { /* Invalid dates leave age unknown, never eligible or known underage. */ }
  if (age === null || age < 0) found.push("missing_date");
  else if (age < 18) found.push("under_18");
  if (!setup?.licenseAttested) found.push("license_not_attested");
  if (setup?.volunteering !== "driving") found.push("not_volunteering");
  return found;
}

export type SetupStep = "license_attestation" | "vehicle" | "restraint_count" | "tier" | "language";

export const SETUP_STEP_TEXT: Readonly<Record<SetupStep, string>> = {
  license_attestation: "License attestation",
  vehicle: "Vehicle and seats",
  restraint_count: "Child restraint count",
  tier: "How often to ask",
  language: "Message language",
};

/** BL-014: readiness is derived from stored fields, never set by anyone. */
export function missingSetupSteps(
  setup: DriverSetup | null,
  vehicle: VehicleRecord | null,
  facts: PersonFacts,
): SetupStep[] {
  const missing: SetupStep[] = [];
  if (!setup?.licenseAttested) missing.push("license_attestation");
  const usable = vehicle && !vehicle.retired ? vehicle : null;
  if (!usable) missing.push("vehicle");
  if (!usable || usable.restraintPositions === null) missing.push("restraint_count");
  if (!setup?.tier) missing.push("tier");
  if (!facts.messageLanguage) missing.push("language");
  return missing;
}

export interface RideAlongFact {
  /** null: a ride-along the plan cannot identify (BL-013 A2). */
  personId: string | null;
  /** null: not known for this person, a missing fact. */
  restraintNeed: RestraintNeed | null;
}

export interface SeatCount {
  riderSeats: number;
  /** null: unknown, because positions are not declared or a ride-along's need is unknown. */
  freeRestraintPositions: number | null;
  unnamedRideAlongs: number;
  restraintsDeclared: boolean;
}

/**
 * term.ride_along / term.rider_seat: rider seats are what remains after the driver and
 * every ride-along, named or not. Restraint positions never exceed what was declared.
 */
export function countSeats(vehicle: Pick<VehicleRecord, "seatCount" | "restraintPositions">, rideAlongs: readonly RideAlongFact[]): SeatCount {
  const riderSeats = Math.max(0, vehicle.seatCount - 1 - rideAlongs.length);
  const unnamed = rideAlongs.filter((row) => row.personId === null).length;
  const unknownNeed = rideAlongs.some((row) => row.personId === null || row.restraintNeed === null);
  let free: number | null = null;
  if (vehicle.restraintPositions !== null && !unknownNeed) {
    const used = rideAlongs.filter((row) => row.restraintNeed !== "none").length;
    free = Math.max(0, vehicle.restraintPositions - used);
  }
  return {
    riderSeats,
    freeRestraintPositions: free,
    unnamedRideAlongs: unnamed,
    restraintsDeclared: vehicle.restraintPositions !== null,
  };
}

/** Whether a party could be offered this car on seats and restraints alone (BL-013 A1). */
export function carCanTakeParty(count: SeatCount, party: { people: number; restraints: number }): boolean {
  if (party.people > count.riderSeats) return false;
  if (party.restraints === 0) return true;
  return count.freeRestraintPositions !== null && count.freeRestraintPositions >= party.restraints;
}

/** BL-013 A3: a blank restraint count is refused; 0 is fine. */
export function parseRestraintCount(value: unknown): { ok: true; value: number } | { ok: false; reason: string } {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    return { ok: false, reason: "Enter a number; 0 is fine" };
  }
  return { ok: true, value };
}

/** BL-012 A4: riders see the driver's phone on that Sunday only, and only if he turned it on. */
export function riderSeesPhone(showPhoneOnDay: boolean, sunday: string, viewingLocalDate: string): boolean {
  return showPhoneOnDay && sunday === viewingLocalDate;
}
