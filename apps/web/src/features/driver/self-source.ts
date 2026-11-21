import type { DriverOfferProps } from "./offer-form.tsx";
import type { OfferTransportOptions } from "./offer-source.ts";
export interface OwnOfferView {
  offerId: string; vehicleId: string; status: "confirmed" | "withdrawn";
  legs: Array<"outbound" | "return">;
  rideAlongs: Partial<Record<"outbound" | "return", { confirmed: boolean; personIds: string[] }>> | null;
}
export interface DriverSelfView {
  occurrenceId: string; inputVersion: string; tenantVersion: number;
  readiness: "ready" | "forbidden" | "missing_fact" | "known_policy_denial";
  canDeclareFirstVehicle?: boolean;
  firstVehicleNeedsHousehold?: boolean;
  firstVehicleNeedsLanguage?: boolean;
  driverFactRevision?: number;
  rideAlongPeople: Array<{ personId: string; displayName: string; missingFacts: string[] }> | null;
  vehicle: { vehicleId: string; label: string; seatCount: number; restraintPositions: number | null; revision: number; retired: boolean } | null;
  offers: OwnOfferView[];
}
export type DriverSelfState = { kind: "ready"; view: DriverSelfView } | { kind: "denied" | "unavailable" };
const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const uuid = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(v);
const text = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
const literal = (v: unknown, allowed: readonly string[]): v is string => typeof v === "string" && allowed.includes(v);
function decode(raw: unknown, occurrenceId: string): DriverSelfView | null {
  if (!object(raw) || raw.occurrenceId !== occurrenceId || typeof raw.inputVersion !== "string" || !/^(0|[1-9]\d*)$/.test(raw.inputVersion)
    || !Number.isSafeInteger(raw.tenantVersion) || Number(raw.tenantVersion) < 0
    || !literal(raw.readiness, ["ready", "forbidden", "missing_fact", "known_policy_denial"])) return null;
  if (raw.rideAlongPeople !== null && (!Array.isArray(raw.rideAlongPeople)
    || !raw.rideAlongPeople.every(p => object(p) && uuid(p.personId) && text(p.displayName)
      && Array.isArray(p.missingFacts) && p.missingFacts.every(text))
    || new Set(raw.rideAlongPeople.map(p => p.personId.toLowerCase())).size !== raw.rideAlongPeople.length)) return null;
  const vehicle = raw.vehicle;
  if (vehicle !== null && (!object(vehicle) || !uuid(vehicle.vehicleId) || !text(vehicle.label)
    || !Number.isSafeInteger(vehicle.seatCount) || Number(vehicle.seatCount) < 2 || Number(vehicle.seatCount) > 15
    || !Number.isSafeInteger(vehicle.revision) || Number(vehicle.revision) < 1 || typeof vehicle.retired !== "boolean"
    || (vehicle.restraintPositions !== null && (!Number.isSafeInteger(vehicle.restraintPositions)
      || Number(vehicle.restraintPositions) < 0 || Number(vehicle.restraintPositions) >= Number(vehicle.seatCount))))) return null;
  if (!Array.isArray(raw.offers) || !raw.offers.every(offer => {
    if (!object(offer) || !uuid(offer.offerId) || !uuid(offer.vehicleId) || !literal(offer.status, ["confirmed", "withdrawn"])
      || !Array.isArray(offer.legs) || !offer.legs.length || offer.legs.length > 2
      || !offer.legs.every(l => literal(l, ["outbound", "return"])) || new Set(offer.legs).size !== offer.legs.length) return false;
    if (offer.rideAlongs === null) return true;
    const offeredLegs = offer.legs;
    return object(offer.rideAlongs) && Object.entries(offer.rideAlongs).every(([leg, value]) => offeredLegs.includes(leg)
      && object(value) && typeof value.confirmed === "boolean" && Array.isArray(value.personIds) && value.personIds.every(uuid)
      && new Set(value.personIds.map(id => id.toLowerCase())).size === value.personIds.length);
  }) || new Set(raw.offers.map(o => o.offerId.toLowerCase())).size !== raw.offers.length) return null;
  return raw as unknown as DriverSelfView;
}
/** Planned D50 GET v2; replace only against reviewed as-built differences.
 * Current source facts stay in memory and are never an authority grant. */
export function createDriverSelfSource(options: Pick<OfferTransportOptions,
  "currentWard" | "currentSessionGeneration" | "lifecycleSignal" | "fetcher">) {
  const send = options.fetcher ?? fetch;
  return { async load(occurrenceId: string): Promise<DriverSelfState> {
    const ward = options.currentWard(), generation = options.currentSessionGeneration();
    const current = () => !options.lifecycleSignal.aborted && options.currentWard() === ward && options.currentSessionGeneration() === generation;
    if (!ward || !generation || !uuid(occurrenceId) || !current()) return { kind: "denied" };
    try {
      const response = await send(`/v1/supply/self?occurrenceId=${encodeURIComponent(occurrenceId)}`, {
        credentials: "same-origin", cache: "no-store", redirect: "error", signal: options.lifecycleSignal,
        headers: { accept: "application/json", "x-seats-ward": ward } });
      if (!current() || [401, 403, 404].includes(response.status)) return { kind: "denied" };
      if (!response.ok) return { kind: "unavailable" };
      const raw: unknown = await response.json(); if (!current()) return { kind: "denied" };
      const view = decode(raw, occurrenceId);
      return !view ? { kind: "unavailable" } : view.readiness === "forbidden" && view.canDeclareFirstVehicle !== true ? { kind: "denied" } : { kind: "ready", view };
    } catch { return { kind: current() ? "unavailable" : "denied" }; }
  } };
}
/** No declaration or pending confirmation is initialized from existing offers. */
export function driverFormFacts(view: DriverSelfView): Pick<DriverOfferProps, "vehicles" | "rideAlongPeople" | "occupancySnapshot" | "expectedVersion" | "readiness"> {
  const occupancySnapshot = JSON.stringify([view.inputVersion, view.tenantVersion, view.readiness, view.vehicle,
    view.rideAlongPeople === null ? null : view.rideAlongPeople.map(p => ({ ...p, missingFacts: [...p.missingFacts].sort() }))
      .sort((a, b) => a.personId.localeCompare(b.personId))]);
  if (view.readiness === "forbidden") return { occupancySnapshot, vehicles: [], rideAlongPeople: null, expectedVersion: view.tenantVersion, readiness: { kind: "denied" } };
  const usable = view.vehicle && !view.vehicle.retired && view.vehicle.restraintPositions !== null;
  return { occupancySnapshot, expectedVersion: view.tenantVersion, rideAlongPeople: view.rideAlongPeople?.filter(p => p.missingFacts.length === 0)
    .map(p => ({ personId: p.personId, displayName: p.displayName })) ?? null,
    vehicles: view.vehicle ? [{ id: view.vehicle.vehicleId,
      label: `${view.vehicle.label} (${view.vehicle.seatCount} total seats including driver; ${view.vehicle.restraintPositions ?? "not declared"} child-restraint positions)`,
      outboundRiderSeats: null, returnRiderSeats: null }] : [],
    readiness: view.readiness === "ready" && usable && view.rideAlongPeople !== null
      ? { kind: "ready" } : { kind: "held", message: "Your current driver, vehicle or household facts need rechecking before this offer can save." } };
}
