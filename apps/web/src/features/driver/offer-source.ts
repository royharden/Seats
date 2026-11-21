import { resourceConflict } from "../../../../../packages/matching/src/resource-conflict.ts";
import type { Direction, DriverOffer } from "../../../../../packages/matching/src/types.ts";

/** T6 consumer contract v2. Foundation supplies lifecycle/CSRF; D48 reconciles
 * commitment/status projection. No browser field is a grant or capacity fact. */
export interface CommitmentWindow { from: string; to: string }
export interface HeldCommitment {
  driverId: string;
  vehicleId: string;
  direction: Direction;
  /** Absent or unusable: not an overlap, and not a window this client may invent. */
  commitmentWindow?: CommitmentWindow | null;
}
export interface OfferInput {
  occurrenceId: string;
  vehicleId: string;
  outbound: boolean;
  return: boolean;
  startPoint: string;
  earliestLeave: string;
  showPhoneOnDay: boolean;
  /** Required declaration for exactly the offered legs; no default empty list. */
  rideAlongs: Partial<Record<"outbound" | "return", { confirmed: true; personIds: readonly string[] }>>;
  /** Checked half-open interval. Absent: this offer does not claim a time span. */
  commitmentWindow?: CommitmentWindow | null;
}
export type OfferResult = { kind: "saved"; offerId: string; version: number }
  | { kind: "refused"; family: string } | { kind: "uncertain" } | { kind: "pending" };
export interface OfferSource {
  submit(input: OfferInput, expectedVersion: number): Promise<OfferResult>;
  hasUncertainIntent(): boolean;
}
export interface OfferTransportOptions {
  currentWard(): string | null;
  currentSessionGeneration(): string | null;
  lifecycleSignal: AbortSignal;
  csrf(signal: AbortSignal): Promise<string | null>;
  fetcher?: typeof fetch;
  newCommandId?: () => string;
  /** Signed-in driver. Absent: no driver identity is invented. */
  driverId?: string | null;
  /** Already held commitments supplied by the caller. This module does not fetch them. */
  heldCommitments?: readonly HeldCommitment[];
}
function usableWindow(window: CommitmentWindow | null | undefined): window is CommitmentWindow {
  if (!window || typeof window.from !== "string" || typeof window.to !== "string") return false;
  const from = Date.parse(window.from);
  const to = Date.parse(window.to);
  return Number.isFinite(from) && Number.isFinite(to) && from < to;
}
function conflictOffer(offerId: string, driverId: string, vehicleId: string, direction: Direction, commitmentWindow: CommitmentWindow): DriverOffer {
  return {
    offerId,
    driver: { id: driverId, sex: null, birthDate: null, licenseAttested: null, fullTimeMissionary: null },
    vehicle: { vehicleId, declaredSeats: null, restraintPositions: null, providedRestraints: [], supportedNeeds: null },
    direction,
    origin: "at_venue",
    departureBucket: "unchecked",
    commitmentWindow,
    rideAlongs: [],
    tier: "ready",
    servedWorkload: 0,
    standingLegIds: [],
    householdId: null,
    twoCarsOptIn: false,
    conditions: {
      directionMatches: true,
      withinTimeWindow: null,
      driverAvailable: null,
      vehicleAvailable: null,
      membershipActive: null,
      requiredFacts: [],
    },
  };
}
function overlapsHeld(
  proposed: { driverId: string | null; vehicleId: string; directions: readonly Direction[]; window: CommitmentWindow | null },
  held: readonly HeldCommitment[],
): boolean {
  if (!usableWindow(proposed.window)) return false;
  for (const direction of proposed.directions) {
    for (const row of held) {
      if (!usableWindow(row.commitmentWindow)) continue;
      const sameVehicle = row.vehicleId === proposed.vehicleId;
      const driverId = proposed.driverId && proposed.driverId.length > 0 ? proposed.driverId : null;
      if (!driverId && !sameVehicle) continue;
      const left = conflictOffer("proposed", driverId ?? row.driverId, proposed.vehicleId, direction, proposed.window);
      const right = conflictOffer("held", row.driverId, row.vehicleId, row.direction, row.commitmentWindow);
      if (resourceConflict(left, right)) return true;
    }
  }
  return false;
}
const uuid = (x: unknown): x is string => typeof x === "string"
  && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(x);
export function createOfferSource(options: OfferTransportOptions): OfferSource {
  const send = options.fetcher ?? fetch;
  let intent: { ward: string; generation: string; signature: string; body: string; sent: boolean } | null = null;
  let busy = false;
  return {
    hasUncertainIntent: () => intent !== null,
    async submit(input, expectedVersion) {
      if (busy) return { kind: "pending" };
      const ward = options.currentWard(), generation = options.currentSessionGeneration();
      if (!ward || !generation || options.lifecycleSignal.aborted) return { kind: "refused", family: "forbidden" };
      if (!uuid(input.occurrenceId) || !uuid(input.vehicleId) || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0
        || typeof input.outbound !== "boolean" || typeof input.return !== "boolean" || (!input.outbound && !input.return)
        || typeof input.startPoint !== "string" || !input.startPoint.trim()
        || typeof input.earliestLeave !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(input.earliestLeave)
        || typeof input.showPhoneOnDay !== "boolean") return { kind: "refused", family: "invalid_request" };
      if (!input.rideAlongs || typeof input.rideAlongs !== "object" || Array.isArray(input.rideAlongs))
        return { kind: "refused", family: "missing_fact" };
      const legs = [...(input.outbound ? ["outbound" as const] : []), ...(input.return ? ["return" as const] : [])];
      if (Object.keys(input.rideAlongs).some(leg => !legs.includes(leg as "outbound" | "return")))
        return { kind: "refused", family: "invalid_request" };
      const declarations: Partial<Record<"outbound" | "return", { confirmed: true; person_ids: string[] }>> = {};
      for (const leg of legs) {
        const declared = input.rideAlongs[leg];
        if (!declared || declared.confirmed !== true) return { kind: "refused", family: "missing_fact" };
        if (!Array.isArray(declared.personIds) || !declared.personIds.every(uuid)
          || new Set(declared.personIds.map(id => id.toLowerCase())).size !== declared.personIds.length)
          return { kind: "refused", family: "invalid_request" };
        declarations[leg] = { confirmed: true, person_ids: [...declared.personIds] };
      }
      const proposedWindow = input.commitmentWindow
        ? { from: input.commitmentWindow.from, to: input.commitmentWindow.to }
        : null;
      if (overlapsHeld(
        { driverId: options.driverId ?? null, vehicleId: input.vehicleId, directions: legs, window: proposedWindow },
        options.heldCommitments ?? [],
      )) return { kind: "refused", family: "capacity_unavailable" };
      // Capture values before CSRF awaits: caller mutation cannot change the pinned intent.
      const payload = { occurrence_id: input.occurrenceId, vehicle_id: input.vehicleId,
        legs, ride_alongs: declarations,
        start_point: input.startPoint.trim(), earliest_leave: input.earliestLeave, show_phone_on_day: input.showPhoneOnDay };
      const signature = JSON.stringify({ expected_version: expectedVersion, payload });
      if (intent && (intent.ward !== ward || intent.generation !== generation || intent.signature !== signature))
        return { kind: "refused", family: "resolve_previous_offer" };
      intent ??= { ward, generation, signature, sent: false,
        body: JSON.stringify({ command_id: options.newCommandId?.() ?? crypto.randomUUID(), tenant_context: ward,
          expected_version: expectedVersion, payload }) };
      const active = intent, earlier = active.sent;
      const current = () => !options.lifecycleSignal.aborted && options.currentWard() === ward
        && options.currentSessionGeneration() === generation;
      busy = true;
      try {
        const token = await options.csrf(options.lifecycleSignal);
        if (!current()) return { kind: "refused", family: "forbidden" };
        if (!token) { if (!earlier) intent = null; return earlier ? { kind: "uncertain" } : { kind: "refused", family: "csrf_unavailable" }; }
        active.sent = true;
        const response = await send("/v1/supply/offers", { method: "POST", credentials: "same-origin", cache: "no-store",
          redirect: "error", signal: options.lifecycleSignal,
          headers: { "content-type": "application/json", "x-seats-ward": ward, "x-seats-csrf": token }, body: active.body });
        const raw: unknown = await response.json();
        if (!current()) return { kind: "refused", family: "forbidden" };
        if (!raw || typeof raw !== "object" || !("family" in raw) || typeof raw.family !== "string") return { kind: "uncertain" };
        const result = raw as { family: string; offerId?: unknown; committedVersion?: unknown };
        if (response.ok && ["committed", "already_applied"].includes(result.family)) {
          if (!uuid(result.offerId) || !Number.isSafeInteger(result.committedVersion) || Number(result.committedVersion) < 1)
            return { kind: "uncertain" };
          intent = null;
          return { kind: "saved", offerId: result.offerId, version: Number(result.committedVersion) };
        }
        if (result.family === "event_revised") {
          if (response.status !== 409 || !("commandId" in result) ||
              result.commandId !== JSON.parse(active.body).command_id) return {kind:"uncertain"};
          intent = null;
          return {kind:"refused",family:"event_revised"};
        }
        if (response.status >= 500 || earlier) return { kind: "uncertain" };
        intent = null;
        return { kind: "refused", family: result.family };
      } catch {
        if (!current()) return { kind: "refused", family: "forbidden" };
        if (active.sent) return { kind: "uncertain" };
        intent = null;
        return { kind: "refused", family: "temporarily_unavailable" };
      } finally { if (!active.sent) intent = null; busy = false; }
    },
  };
}
