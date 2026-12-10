/**
 * Confirmed places (P15A): the only places whose coordinates a drive-time provider may be sent.
 *
 * A member's typed pickup or a driver's typed start becomes a ConfirmedPlace only after that same
 * member pressed "check this address" and confirmed one candidate they were shown. The confirm is
 * stored as a consent record (who, when, which candidate, which provider). A venue is entered by
 * the ward owner, is not a member's home, and needs no member confirm: its confirmedBy is null.
 *
 * Nothing here calls a provider. Readers return only confirmed, provider-eligible places; a place
 * that is unconfirmed, "Location needs checking" or area-only is simply absent, and its stop
 * keeps the synthetic path.
 */

import { isProviderEligible, placeRouting } from "./place.ts";
import type { PlaceProvenance, PlaceRecord } from "./place.ts";
import type { LatLon, PlacePrecision } from "./types.ts";

export type ConfirmedPlaceOwnerKind = "pickup" | "driver_start" | "venue";

export interface ConfirmedPlace {
  placeId: string;
  revision: number;
  ownerKind: ConfirmedPlaceOwnerKind;
  /**
   * What the place belongs to: pickup_snapshot.snapshot_id for a pickup, supply_offer.offer_id for
   * a driver start, occurrence.occurrence_id for a venue.
   */
  refId: string;
  point: LatLon;
  /** Never "area_only": an area-only place is not routable and is never returned. */
  precision: PlacePrecision;
  provenance: PlaceProvenance;
  /** The confirming member's person id; null for an owner-entered venue. */
  confirmedBy: string | null;
  confirmedAt: string;
}

/** The scope a reader is asked for: one occurrence of one ward. */
export interface ConfirmedPlaceScope {
  tenantId: string;
  occurrenceId: string;
}

/**
 * Reader contract (implemented by apps/api/src/places/confirmed-place-store.ts). `Tx` is the
 * caller's database transaction type. Returns only confirmed, provider-eligible places.
 */
export type ReadConfirmedPlaces<Tx> = (tx: Tx, scope: ConfirmedPlaceScope) => Promise<ConfirmedPlace[]>;

/**
 * The ConfirmedPlace for a member-confirmed record, or null when the record is not provider
 * eligible (unconfirmed, needs checking, area-only, or confirmed without a member consent).
 */
export function confirmedPlaceOf(record: PlaceRecord, owner: { ownerKind: "pickup" | "driver_start"; refId: string }): ConfirmedPlace | null {
  if (!isProviderEligible(record)) return null;
  const routing = placeRouting(record);
  const confirmation = record.confirmation;
  if (!routing.routable || record.provenance === null || confirmation === null || confirmation === undefined) return null;
  return {
    placeId: record.placeId,
    revision: record.revision,
    ownerKind: owner.ownerKind,
    refId: owner.refId,
    point: { lat: routing.point.lat, lon: routing.point.lon },
    precision: routing.precision,
    provenance: { ...record.provenance },
    confirmedBy: confirmation.memberId,
    confirmedAt: confirmation.confirmedAt,
  };
}
