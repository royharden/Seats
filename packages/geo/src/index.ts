/**
 * @seats/geo: geography adapter semantics for WP-05 (02-policy-matching "Geography contract";
 * BL-008, BL-030).
 *
 * Real behavior: exact-key travel matrix with labeled hour mismatch and staleness, place records
 * with verbatim typed text and precision labels, geocode classification through a typed port,
 * the provider storage gate, refresh rules, haversine ranking that cannot certify time, scoped
 * request builders with full-roster refusal, and leader-panel helper status.
 *
 * The default GeocoderPort replays recorded fixtures (fictional, not live provider responses) and
 * makes no network call. geoapify.ts holds the live Geoapify geocode and route-matrix clients,
 * used only when GEO_PROVIDER=geoapify. STUB / named placeholder: Google and OpenCage clients and
 * map tiles are not implemented.
 *
 * There is no boundary or outline logic: no outline decides placement (BL-030 G6).
 */

export type { ProviderName, ProviderDestination, ProviderUse, ProviderRecord, ProviderRecordStub, RouteContextStub, ProviderGateReason, ProviderGateDecision } from "./cache.ts";
export { PROVIDER_CACHE_LABEL, admitProviderRecord, isRoutingProvider, sameRouteContext } from "./cache.ts";

export type { PlacePrecision, PlaceRef, LatLon, ProviderResult } from "./types.ts";
export { parseInstant } from "./types.ts";

export type { MatrixQuality, MatrixLookup, MatrixEntry, TravelMatrix, TravelMatrixOptions, RecordedMatrixFixture } from "./matrix.ts";
export { createTravelMatrix, departureBucket, secondsToMinutes, RECORDED_MATRIX_FIXTURE_LABEL, recordedMatrixEntries } from "./matrix.ts";

export type { RouteObservation, RouteReason, RouteClassification, TimingLabel } from "./route.ts";
export { classifyRoute, classifyMatrixLookup, timingLabel } from "./route.ts";

export type {
  MatchKind,
  GeocodeCandidate,
  StoredCandidate,
  PlaceProvenance,
  PlaceStatus,
  PlaceRecord,
  GeocodeClassification,
  PlaceRouting,
  PlaceConfirmation,
} from "./place.ts";
export type { ConfirmedPlace, ConfirmedPlaceOwnerKind, ConfirmedPlaceScope, ReadConfirmedPlaces } from "./confirmed-place.ts";
export { confirmedPlaceOf } from "./confirmed-place.ts";
export {
  LABEL_NEEDS_CHECKING,
  LABEL_NEEDS_PLACEMENT,
  LABEL_APPROXIMATE,
  LABEL_MAP_POSITION,
  precisionForMatch,
  isWellFormedCandidate,
  storeCandidate,
  createPlaceDraft,
  confirmPlace,
  memberConfirmPlace,
  isProviderEligible,
  correctPlace,
  placeRouting,
  placeStatusLabel,
  driverCardAddress,
  planLocationIsCurrent,
} from "./place.ts";

export type { GeocoderPort, RecordedGeocodeFixture, RecordedGeocoder } from "./geocode.ts";
export { DEFAULT_PLAUSIBLE_CONFIDENCE, RECORDED_FIXTURE_LABEL, createRecordedGeocoder, classifyGeocodeResult, lookupAddress } from "./geocode.ts";

export type { GeoProviderSelection, GeoapifyFetch, GeoapifyClientOptions } from "./geoapify.ts";
export {
  GEOAPIFY_GEOCODE_URL,
  GEOAPIFY_MATRIX_URL,
  GEOAPIFY_ATTRIBUTION,
  selectGeoProvider,
  geoapifyApiKey,
  createConfiguredGeocoder,
  createGeoapifyGeocoder,
  fetchGeoapifyMatrix,
} from "./geoapify.ts";

export type {
  RequestRefusalReason,
  ScopedRequest,
  RefusedRequest,
  GeocodeRequestPayload,
  MatrixRequestPlace,
  MatrixRequestInput,
  MatrixRequestPayload,
} from "./requests.ts";
export {
  MAX_ADDRESS_LENGTH,
  DEFAULT_MAX_MATRIX_PLACES,
  canonicalJson,
  sha256Hex,
  requestLogRecord,
  codePointLength,
  normalizeAddressQuery,
  validateTypedAddress,
  buildGeocodeRequest,
  buildMatrixRequest,
} from "./requests.ts";

export type { InvalidationKind, RefreshInput, RefreshReason, RefreshDecision } from "./freshness.ts";
export { MAX_REFRESH_AGE_DAYS, refreshDue, routeFreshness } from "./freshness.ts";

export type { HaversineRank } from "./haversine.ts";
export { haversineRank, rankByHaversine } from "./haversine.ts";

export type { HelperStatusInput, HelperStatus } from "./status.ts";
export { helperStatus } from "./status.ts";

// Display-only ward outline import validation (P6); never an input to placement or membership.
export { BOUNDARY_MAX_BYTES, BOUNDARY_MAX_VERTICES, parseWardBoundary, parseWardBoundaryFile, parseWardBoundaryKml, type BoundaryParse, type WardOutline } from "./boundary.ts";
