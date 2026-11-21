import type { Tx } from "@seats/db";
import type { Direction, DriverFacts, DriverOffer, LegConditions, Occupant, PlaceRef, RestraintKind, SundayMatchScope, Vehicle, YesSupplySnapshot } from "./matching-supply-contract.ts";
import { ageOn } from "./rules.ts";

/** Ports are PROVISIONAL, not installed authenticated/current-database adapters.
 * Every call must read the SAME authorized transaction snapshot; inputVersion is
 * obtained from its actual authority, never echoed from requested scope.
 */
export interface SupplySnapshotGrant {
  scope: SundayMatchScope;
  sunday: string;
  localDate: string;
  scheduled: boolean;
}
export interface StoredYes extends Record<string, unknown> {
  offer_id: string; occurrence_id: string; sunday: string; driver_person_id: string; vehicle_id: string;
  status: "confirmed" | "withdrawn"; source: string; phase: "before_cutoff" | "after_cutoff" | "after_late_close";
  channel: "app" | "sms"; answered_at: string; show_phone_on_day: boolean;
  household_revision: number; vehicle_revision: number; start_point: string | null; earliest_leave: string | null;
  legs: Direction[]; ride_alongs: (string | null)[];
  /** Affirmative, persisted per-leg declaration. Missing legacy data holds. */
  occupancy: Partial<Record<Direction,{declared_by:string|null;declared_at:string|null;count:number|null;person_ids:string[]}>>;
  vehicle_household_id: string | null; seat_count: number | null; restraint_positions: number | null;
  current_vehicle_revision: number | null; retired: boolean | null; member_present: boolean;
  volunteering: string | null; license_attested: boolean | null; tier: string | null; rest_switch: boolean | null;
  default_start_point: string | null; default_earliest_leave: string | null;
}
export interface CurrentYesFacts {
  driver: DriverFacts;
  vehicle: Vehicle;
  /** Current source adapter supplies every offered leg explicitly. The legacy
   * common inventory remains a construction-port bridge, never a per-leg default. */
  providedRestraintsByLeg?:Partial<Record<Direction,readonly RestraintKind[]>>;
  /** Explicit per-leg travel facts for exactly that leg's named declaration. */
  rideAlongFactsByLeg?:Partial<Record<Direction,readonly RideAlongTravelFacts[]>>;
  householdId: string;
  householdRevision: number;
  membershipActive: boolean | null;
  rideAlongs: readonly Occupant[];
  /** Required canonical fields have no guessed zero/false. Resting YES remains YES. */
  resting: boolean | null;
  servedWorkload: number;
  standingLegIds: readonly string[];
  twoCarsOptIn: boolean | null;
  /** Resolve stored Sunday limits vs saved-default provenance, not current defaults alone. */
  limitsResolved: boolean;
  legs: Partial<Record<Direction, { origin: PlaceRef | "at_venue"; departureBucket: string; conditions: LegConditions }>>;
  /** CURRENT delivery state only. It cannot establish historical YES acceptance. */
  consent: "allowed" | "texts_stopped" | "unknown";
}
export type RideAlongTravelFacts=Pick<Occupant,"id"|"restraint"|"seatOccupyingEquipment"|"travelNeeds"|"householdMembership">;
export interface YesSupplyPorts {
  snapshot(scope: SundayMatchScope, tx: Tx): Promise<SupplySnapshotGrant | null>;
  /** Current clock/intake and live-plan authority; late before T-150 may be automatic. */
  disposition(grant: SupplySnapshotGrant, stored: StoredYes, tx: Tx): Promise<"automatic" | "outside_automatic" | "phase_unresolved" | "current_plan_unresolved">;
  facts(grant: SupplySnapshotGrant, stored: StoredYes, tx: Tx): Promise<CurrentYesFacts | null>;
  /** PROVISIONAL historical intake authority, bound to this stored offer/driver/occurrence
   * in the same snapshot. Resolve original receipt acceptance and prior STOP/START
   * chronology from authoritative history. Neither current consent nor answered_at
   * alone proves it. Absent/unknown history holds SMS; no event times are invented.
   */
  acceptedReceipt?(grant: SupplySnapshotGrant, stored: StoredYes, tx: Tx): Promise<"accepted_at_receipt" | "not_accepted_at_receipt" | "unknown">;
}
export type SupplyHold = "invalid_scope" | "not_authorized" | "scope_mismatch" | "stale_snapshot" | "cancelled" | "missing_fact" | "source_changed" | "phase_unresolved" | "current_plan_unresolved" | "source_unavailable";
export type YesSupplyResult = { ok: true; snapshot: YesSupplySnapshot } | { ok: false; reason: SupplyHold };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const text = (x: unknown): x is string => typeof x === "string" && x.trim().length > 0;
const natural = (x: unknown): x is number => Number.isInteger(x) && Number(x) >= 0;
const nullableBool = (x: unknown) => x === null || typeof x === "boolean";
const kind = (x: unknown) => ["infant_seat", "convertible_seat", "booster_seat"].includes(String(x));
const isoDate = (x: unknown): x is string => typeof x === "string" && /^\d{4}-\d{2}-\d{2}$/.test(x) && new Date(x + "T12:00:00Z").toISOString().slice(0, 10) === x;
function person(x: DriverFacts | Occupant): boolean {
  return x != null && text(x.id) && (x.sex === null || x.sex === "male" || x.sex === "female") && (x.birthDate === null || isoDate(x.birthDate));
}
function validVehicle(x: Vehicle): boolean {
  return x != null && text(x.vehicleId) && (x.declaredSeats === null || (natural(x.declaredSeats) && x.declaredSeats >= 2))
    && (x.restraintPositions === null || (Array.isArray(x.restraintPositions) && x.restraintPositions.every(p => text(p.positionId) && Array.isArray(p.fits) && p.fits.every(kind))
      && new Set(x.restraintPositions.map(p => p.positionId)).size === x.restraintPositions.length))
    && Array.isArray(x.providedRestraints) && x.providedRestraints.every(kind)
    && (x.supportedNeeds === null || (Array.isArray(x.supportedNeeds) && x.supportedNeeds.every(text)));
}
function occupant(x: Occupant): boolean {
  return person(x) && x.role === "ride_along" && (x.inDriverHousehold === true || (x.inDriverHousehold===null
    && x.householdMembership!==undefined && (x.householdMembership.householdId===null || text(x.householdMembership.householdId)) && text(x.householdMembership.sourceRevision))) && natural(x.seatOccupyingEquipment)
    && (x.restraint === null || (kind(x.restraint.kind) && ["rider", "vehicle"].includes(x.restraint.suppliedBy)))
    && Array.isArray(x.travelNeeds) && x.travelNeeds.every(n => text(n.code) && typeof n.representable === "boolean");
}
function condition(x: LegConditions): boolean {
  return x != null && x.directionMatches === true && nullableBool(x.withinTimeWindow) && nullableBool(x.driverAvailable)
    && nullableBool(x.vehicleAvailable) && x.membershipActive === true && Array.isArray(x.requiredFacts)
    && x.requiredFacts.every(f => text(f.name) && typeof f.known === "boolean");
}
const hold = (reason: SupplyHold): YesSupplyResult => ({ ok: false, reason });
function grantProblem(scope: SundayMatchScope, g: SupplySnapshotGrant | null): SupplyHold | null {
  if (!g) return "not_authorized";
  if (g.scope.tenantId !== scope.tenantId || g.scope.occurrenceId !== scope.occurrenceId) return "scope_mismatch";
  if (g.scope.inputVersion !== scope.inputVersion) return "stale_snapshot";
  if (!isoDate(g.sunday) || !isoDate(g.localDate) || typeof g.scheduled !== "boolean") return "missing_fact";
  return g.scheduled ? null : "cancelled";
}

/** Actual supply columns; LEFT joins keep incomplete live obligations visible for a whole hold. */
export const YES_SUPPLY_SQL = `SELECT o.offer_id::text, o.occurrence_id::text, o.sunday::text,
 o.driver_person_id::text, o.vehicle_id::text, o.status, o.source, o.phase, o.channel,
 o.answered_at::text, o.show_phone_on_day, o.household_revision, o.vehicle_revision,
 o.start_point, to_char(o.earliest_leave, 'HH24:MI') AS earliest_leave,
 v.household_id::text AS vehicle_household_id, p.seat_count, p.restraint_positions,
 p.revision AS current_vehicle_revision,
 CASE WHEN p.vehicle_id IS NULL OR v.vehicle_id IS NULL THEN NULL
 ELSE (p.retired_at IS NOT NULL OR v.retired_at IS NOT NULL) END AS retired,
 s.volunteering, (s.license_attested_at IS NOT NULL) AS license_attested, s.tier, s.rest_switch,
 s.default_start_point, to_char(s.default_earliest_leave, 'HH24:MI') AS default_earliest_leave,
 EXISTS (SELECT 1 FROM membership m WHERE m.tenant_id = o.tenant_id AND m.person_id = o.driver_person_id) AS member_present,
 COALESCE((SELECT array_agg(l.leg ORDER BY l.leg) FROM supply_offer_leg l
 WHERE l.tenant_id = o.tenant_id AND l.offer_id = o.offer_id), '{}') AS legs,
 COALESCE((SELECT array_agg(x.person_id ORDER BY x.first_position,x.person_id) FROM
   (SELECT r.person_id::text, min(CASE r.leg WHEN 'outbound' THEN 0 ELSE 100 END+r.position) AS first_position
    FROM supply_offer_leg_ride_along r WHERE r.tenant_id=o.tenant_id AND r.offer_id=o.offer_id GROUP BY r.person_id) x), '{}') AS ride_alongs,
 COALESCE((SELECT jsonb_object_agg(l.leg,jsonb_build_object('declared_by',l.occupancy_declared_by::text,
   'declared_at',l.occupancy_declared_at::text,'count',l.occupancy_declared_count,
   'person_ids',COALESCE((SELECT jsonb_agg(r.person_id::text ORDER BY r.position) FROM supply_offer_leg_ride_along r
     WHERE r.tenant_id=l.tenant_id AND r.offer_id=l.offer_id AND r.leg=l.leg),'[]'::jsonb)))
   FROM supply_offer_leg l WHERE l.tenant_id=o.tenant_id AND l.offer_id=o.offer_id),'{}'::jsonb) AS occupancy
 FROM supply_offer o
 LEFT JOIN supply_vehicle v ON v.tenant_id = o.tenant_id AND v.vehicle_id = o.vehicle_id
 LEFT JOIN supply_physical_vehicle p ON p.vehicle_id = o.vehicle_id
 LEFT JOIN supply_driver_setup s ON s.tenant_id = o.tenant_id AND s.person_id = o.driver_person_id
 WHERE o.tenant_id = $1::uuid AND o.occurrence_id = $2::uuid AND o.status = 'confirmed'
 ORDER BY o.answered_at, o.offer_id`;

export function createYesSupplyReader(ports: YesSupplyPorts) {
  return { async yesOffersForMatching(scope: SundayMatchScope, tx: Tx): Promise<YesSupplyResult> {
    if (!scope || !UUID.test(scope.tenantId) || !UUID.test(scope.occurrenceId) || !text(scope.inputVersion)) return hold("invalid_scope");
    try {
      const grant = await ports.snapshot(scope, tx);
      const problem = grantProblem(scope, grant);
      if (problem) return hold(problem);
      const current = grant!;
      const rows = await tx.query<StoredYes>(YES_SUPPLY_SQL, [current.scope.tenantId, current.scope.occurrenceId]);
      const offers: DriverOffer[] = [];
      const seen = new Set<string>();
      for (const row of rows) {
        if (row.status !== "confirmed") return hold("source_changed");
        if (row.occurrence_id !== current.scope.occurrenceId || row.sunday !== current.sunday || !UUID.test(row.offer_id)
          || seen.has(row.offer_id) || !Array.isArray(row.legs) || row.legs.length === 0 || row.legs.length > 2
          || new Set(row.legs).size !== row.legs.length || row.legs.some(l => l !== "outbound" && l !== "return")) return hold("source_changed");
        seen.add(row.offer_id);
        const disposition = await ports.disposition(current, row, tx);
        if (disposition === "phase_unresolved" || disposition === "current_plan_unresolved") return hold(disposition);
        if (disposition === "outside_automatic") continue;
        if (disposition !== "automatic") return hold("missing_fact");
        const f = await ports.facts(current, row, tx);
        if (!f || !person(f.driver) || !validVehicle(f.vehicle) || !text(f.householdId) || !natural(f.householdRevision)
          || f.membershipActive !== true || !row.member_present || row.volunteering !== "driving" || row.license_attested !== true
          || f.driver.licenseAttested !== true || !nullableBool(f.driver.fullTimeMissionary) || !Array.isArray(f.rideAlongs)
          || !Array.isArray(row.ride_alongs) || row.ride_alongs.some(id => id === null) || f.rideAlongs.some(o => !occupant(o))
          || f.rideAlongs.length !== row.ride_alongs.length || f.rideAlongs.some((o, i) => o.id !== row.ride_alongs[i])
          || typeof f.resting !== "boolean" || !natural(f.servedWorkload) || !Array.isArray(f.standingLegIds) || !f.standingLegIds.every(text)
          || typeof f.twoCarsOptIn !== "boolean" || f.limitsResolved !== true || f.consent === "unknown"
          || !["allowed", "texts_stopped"].includes(f.consent) || !["app", "sms"].includes(row.channel)) return hold("missing_fact");
        if (row.channel === "sms") {
          const intake = await ports.acceptedReceipt?.(current, row, tx);
          if (intake === "not_accepted_at_receipt") return hold("source_changed");
          if (intake !== "accepted_at_receipt") return hold("missing_fact");
          // A later STOP still suppresses delivery; it is never a ride release.
          // This read-only matcher projection sends nothing and changes no consent.
        }
        if (f.driver.fullTimeMissionary === true || (f.driver.birthDate !== null && ageOn(f.driver.birthDate, current.sunday) < 18)) return hold("source_changed");
        if (row.retired !== false || row.vehicle_household_id !== f.householdId || f.householdRevision !== row.household_revision
          || row.current_vehicle_revision !== row.vehicle_revision || f.driver.id !== row.driver_person_id || f.vehicle.vehicleId !== row.vehicle_id
          || f.vehicle.declaredSeats !== row.seat_count || (f.vehicle.restraintPositions?.length ?? null) !== row.restraint_positions) return hold("source_changed");
        if (row.seat_count === null || !row.occupancy || typeof row.occupancy!=="object"
          || Object.keys(row.occupancy).some(leg=>!row.legs.includes(leg as Direction))) return hold("missing_fact");
        const declaredIds=new Set(row.legs.flatMap(leg=>row.occupancy[leg]?.person_ids??[]));
        if(declaredIds.size!==row.ride_alongs.length || row.ride_alongs.some(id=>id===null || !declaredIds.has(id)))return hold("missing_fact");
        const tier = row.tier === "every_week" || row.tier === "every_week_with_breaks" ? "ready"
          : row.tier === "ask_others_first" ? "ask_others_first" : row.tier === "emergencies_only" ? "emergency" : null;
        if (!tier || typeof row.rest_switch !== "boolean") return hold("missing_fact");
        for (const direction of row.legs) {
          const provided=f.providedRestraintsByLeg===undefined?f.vehicle.providedRestraints:f.providedRestraintsByLeg[direction];
          if(!Array.isArray(provided) || !provided.every(kind))return hold("missing_fact");
          const declaration=row.occupancy[direction];
          if(!declaration || declaration.declared_by!==row.driver_person_id || typeof declaration.declared_at!=="string"
            || !Number.isFinite(Date.parse(declaration.declared_at)) || !Number.isSafeInteger(declaration.count)
            || declaration.count!==declaration.person_ids?.length || !Array.isArray(declaration.person_ids)
            || new Set(declaration.person_ids).size!==declaration.person_ids.length
            || declaration.person_ids.some(id=>!f.rideAlongs.some(person=>person.id===id)))return hold("missing_fact");
          const legTravel=f.rideAlongFactsByLeg?.[direction];
          if(f.rideAlongFactsByLeg!==undefined && (!Array.isArray(legTravel) || legTravel.length!==declaration.person_ids.length
            || legTravel.some((p,i)=>p.id!==declaration.person_ids[i])))return hold("missing_fact");
          const legRideAlongs=declaration.person_ids.map((id,i)=>{
            const person=f.rideAlongs.find(person=>person.id===id)!,travel=legTravel?.[i];
            return travel?{...person,restraint:travel.restraint,seatOccupyingEquipment:travel.seatOccupyingEquipment,travelNeeds:travel.travelNeeds}:person;
          });
          if(legRideAlongs.some(p=>!occupant(p)))return hold("missing_fact");
          if(1+legRideAlongs.length+legRideAlongs.reduce((n,o)=>n+o.seatOccupyingEquipment,0)>row.seat_count)return hold("missing_fact");
          const leg = f.legs[direction];
          if (!leg || !text(leg.departureBucket) || !condition(leg.conditions)
            || (leg.origin !== "at_venue" && (!leg.origin || !text(leg.origin.placeId) || !natural(leg.origin.revision)))) return hold("missing_fact");
          offers.push({ offerId: row.offer_id + ":" + direction, direction,
            driver: { id: f.driver.id, sex: f.driver.sex, birthDate: f.driver.birthDate, licenseAttested: f.driver.licenseAttested, fullTimeMissionary: f.driver.fullTimeMissionary },
            vehicle: { vehicleId: f.vehicle.vehicleId, declaredSeats: f.vehicle.declaredSeats,
              restraintPositions: f.vehicle.restraintPositions?.map(p => ({ positionId: p.positionId, fits: [...p.fits] })) ?? null,
              providedRestraints: [...provided], supportedNeeds: f.vehicle.supportedNeeds === null ? null : [...f.vehicle.supportedNeeds] },
            origin: leg.origin === "at_venue" ? "at_venue" : { placeId: leg.origin.placeId, revision: leg.origin.revision }, departureBucket: leg.departureBucket,
            rideAlongs: legRideAlongs.map(o => ({ id: o.id, sex: o.sex, birthDate: o.birthDate, role: o.role, inDriverHousehold: o.inDriverHousehold,
              ...(o.householdMembership===undefined?{}:{householdMembership:{...o.householdMembership}}),
              restraint: o.restraint === null ? null : { kind: o.restraint.kind, suppliedBy: o.restraint.suppliedBy },
              seatOccupyingEquipment: o.seatOccupyingEquipment, travelNeeds: o.travelNeeds.map((n: { code: string; representable: boolean }) => ({ code: n.code, representable: n.representable })) })),
            tier, servedWorkload: f.servedWorkload, standingLegIds: [...f.standingLegIds], householdId: f.householdId, twoCarsOptIn: f.twoCarsOptIn,
            conditions: { directionMatches: leg.conditions.directionMatches, withinTimeWindow: leg.conditions.withinTimeWindow, driverAvailable: leg.conditions.driverAvailable,
              vehicleAvailable: leg.conditions.vehicleAvailable, membershipActive: leg.conditions.membershipActive, requiredFacts: leg.conditions.requiredFacts.map(r => ({ name: r.name, known: r.known })) } });
        }
      }
      const after = await ports.snapshot(scope, tx);
      const changed = grantProblem(scope, after);
      if (changed) return hold(changed);
      if (after!.sunday !== current.sunday || after!.localDate !== current.localDate) return hold("stale_snapshot");
      return { ok: true, snapshot: { scope: { ...current.scope }, yesOffers: offers } };
    } catch { return hold("source_unavailable"); }
  } };
}
