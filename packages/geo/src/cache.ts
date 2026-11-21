/**
 * Provider storage gate (WP-05 geography contract, 02-policy-matching "Geography contract").
 *
 * The gate rules below are real behavior:
 * - Google output is transient only. It never enters geoapify_cache, audit_json, queue, log,
 *   maplibre or app_commitment, even when a result claims persistence_allowed.
 * - A foreign provider never enters the Geoapify cache.
 * - OpenCage is a geocoding fallback only, never a routing or matrix source.
 * - Derived provider data can never be stored as an app-authored commitment.
 * - A record whose storage policy forbids persistence stays transient.
 * - Storage permission and route freshness are separate: this gate never reads freshness,
 *   so a persisted record can be stale and a fresh record may be non-persistable.
 *
 * STUB / named placeholder: the live Geoapify, Google and OpenCage HTTP clients are not in this
 * package. Nothing here makes a network call. The ProviderRecordStub shape (label "stub") is the
 * inherited T1 contract kept for evals/matching/provider-cache.test.ts; new callers pass a
 * ProviderRecord with no label.
 *
 * This module deliberately has no module imports (the T1 eval checks that).
 */

export const PROVIDER_CACHE_LABEL = "stub" as const;

export type ProviderName = "geoapify" | "google" | "opencage";

export type ProviderDestination =
  | "transient"
  | "geoapify_cache"
  | "audit_json"
  | "queue"
  | "log"
  | "maplibre"
  | "app_commitment";

/** What the provider output is used for. OpenCage may only ever be "geocode". */
export type ProviderUse = "geocode" | "routing" | "matrix" | "tiles";

/** Current record shape for the storage gate. */
export interface ProviderRecord {
  provider: ProviderName;
  /** True when the value was computed by a provider (coordinates, durations, labels). */
  derived: boolean;
  destination: ProviderDestination;
  /** Optional: when present, OpenCage is refused for anything but geocoding. */
  use?: ProviderUse;
  /**
   * Optional: the result's storage permission (ProviderResult.persistence_allowed).
   * When false, only the transient destination is admitted. Independent of freshness.
   */
  persistenceAllowed?: boolean;
}

/** Inherited T1 shape. Kept so the T1 eval keeps compiling; behavior is the same gate. */
export interface ProviderRecordStub extends ProviderRecord {
  label: typeof PROVIDER_CACHE_LABEL;
}

export interface RouteContextStub {
  label: typeof PROVIDER_CACHE_LABEL;
  provider: ProviderName;
  profile: string;
}

export type ProviderGateReason =
  | "google_transient_only"
  | "opencage_not_routing_cache"
  | "opencage_geocoding_only"
  | "foreign_provider_cache"
  | "derived_not_app_authored"
  | "persistence_not_allowed";

export type ProviderGateDecision = { admitted: false; reason: ProviderGateReason } | { admitted: true; reason: "ok" };

const PROVIDERS = new Set<ProviderName>(["geoapify", "google", "opencage"]);
const DESTINATIONS = new Set<ProviderDestination>([
  "transient",
  "geoapify_cache",
  "audit_json",
  "queue",
  "log",
  "maplibre",
  "app_commitment",
]);
const USES = new Set<ProviderUse>(["geocode", "routing", "matrix", "tiles"]);

export function admitProviderRecord(record: ProviderRecord | ProviderRecordStub): ProviderGateDecision {
  if ("label" in record && (record as { label: unknown }).label !== PROVIDER_CACHE_LABEL) {
    throw new Error("provider record must be labeled stub (inherited T1 shape) or carry no label");
  }
  if (!PROVIDERS.has(record.provider)) throw new Error("provider must be geoapify, google, or opencage");
  if (!DESTINATIONS.has(record.destination)) throw new Error("destination is not a known store");
  if (typeof record.derived !== "boolean") throw new Error("derived must be boolean");
  if (record.use !== undefined && !USES.has(record.use)) throw new Error("use must be geocode, routing, matrix, or tiles");
  if (record.persistenceAllowed !== undefined && typeof record.persistenceAllowed !== "boolean") {
    throw new Error("persistenceAllowed must be boolean");
  }

  // Google stays transient whatever the result claims about persistence.
  if (record.provider === "google" && record.destination !== "transient") {
    return { admitted: false, reason: "google_transient_only" };
  }
  if (record.provider === "opencage" && record.destination === "geoapify_cache") {
    return { admitted: false, reason: "opencage_not_routing_cache" };
  }
  if (record.provider === "opencage" && record.use !== undefined && record.use !== "geocode") {
    return { admitted: false, reason: "opencage_geocoding_only" };
  }
  if (record.destination === "geoapify_cache" && record.provider !== "geoapify") {
    return { admitted: false, reason: "foreign_provider_cache" };
  }
  if (record.derived && record.destination === "app_commitment") {
    return { admitted: false, reason: "derived_not_app_authored" };
  }
  if (record.persistenceAllowed === false && record.destination !== "transient") {
    return { admitted: false, reason: "persistence_not_allowed" };
  }
  return { admitted: true, reason: "ok" };
}

/** True when the provider may be used as a routing or matrix source. OpenCage never is. */
export function isRoutingProvider(provider: ProviderName): boolean {
  return provider === "geoapify" || provider === "google";
}

/**
 * Two matrix cells share a context only when the provider and profile match.
 * A Google backup is a whole separate context; cells are never mixed.
 */
export function sameRouteContext(
  left: RouteContextStub | { provider: ProviderName; profile: string },
  right: RouteContextStub | { provider: ProviderName; profile: string },
): boolean {
  for (const side of [left, right]) {
    if ("label" in side && (side as { label: unknown }).label !== PROVIDER_CACHE_LABEL) {
      throw new Error("route context must be labeled stub (inherited T1 shape) or carry no label");
    }
  }
  return left.provider === right.provider && left.profile === right.profile;
}
