/** Member's own "check this address" transport (P15A endpoints). Nothing is sent
 * until the member asks: `check` is the only call that passes a saved address to
 * the map lookup, and `confirm` only names a candidate the member was shown. */
export type PlaceOwnerKind = "pickup" | "driver_start";
export type PlacePrecision = "exact_address" | "approximate_road" | "area_only";
export interface PlaceCandidateView { candidateId: string; precision: PlacePrecision; mapPositionLabel: string; label: string | null }
export interface PlaceTarget { ownerKind: PlaceOwnerKind; refId: string; /** The saved text, when this view holds it. */ typedText?: string }
export type PlaceCheckResult =
  | { kind: "candidates"; placeId: string; revision: number; candidates: PlaceCandidateView[]; attribution: string | null }
  | { kind: "needs_checking"; placeId: string; revision: number; label: string; attribution: string | null }
  | { kind: "denied" | "unavailable" | "refused" };
export type PlaceConfirmResult =
  | { kind: "confirmed"; placeId: string; revision: number; precision: PlacePrecision; label: string | null; providerEligible: boolean; attribution: string | null }
  | { kind: "denied" | "unavailable" | "refused" };
export interface PlaceCheckTransport {
  currentWard(): string | null; currentSessionGeneration(): string | null; lifecycleSignal: AbortSignal;
  csrf(signal: AbortSignal): Promise<string | null>; fetcher?: typeof fetch;
}
/** The member's own saved text and the place's current state. Reading it sends nothing to a map service. */
export type PlaceOwnResult =
  | { kind: "ready"; typedText: string; place: null | Extract<PlaceConfirmResult, { kind: "confirmed" }> | { kind: "needs_checking"; label: string } | { kind: "unconfirmed" } }
  | { kind: "absent" | "denied" | "unavailable" };
export interface PlaceCheckSource {
  own(target: PlaceTarget): Promise<PlaceOwnResult>;
  check(target: PlaceTarget & { typedText: string }): Promise<PlaceCheckResult>;
  confirm(placeId: string, candidateId: string): Promise<PlaceConfirmResult>;
}
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const uuid = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const text = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
const optionalText = (v: unknown): v is string | null => v === null || text(v);
const revision = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 1;
const precision = (v: unknown): v is PlacePrecision => v === "exact_address" || v === "approximate_road" || v === "area_only";
/** Success bodies arrive as `{ value: ... }`. */
const unwrap = (raw: unknown): Record<string, unknown> | null => object(raw) && object(raw.value) ? raw.value : null;

function decodeCheck(raw: unknown): PlaceCheckResult | null {
  const v = unwrap(raw);
  if (!v || !uuid(v.place_id) || !revision(v.revision) || !optionalText(v.attribution) || !Array.isArray(v.candidates)) return null;
  if (v.status === "needs_checking") return text(v.label)
    ? { kind: "needs_checking", placeId: v.place_id, revision: v.revision, label: v.label, attribution: v.attribution } : null;
  if (v.status !== "candidates" || v.candidates.length === 0) return null;
  const candidates: PlaceCandidateView[] = [];
  for (const c of v.candidates) {
    if (!object(c) || !text(c.candidate_id) || !precision(c.precision) || typeof c.map_position_label !== "string" || !optionalText(c.label)
      || candidates.some(prior => prior.candidateId === c.candidate_id)) return null;
    candidates.push({ candidateId: c.candidate_id, precision: c.precision, mapPositionLabel: c.map_position_label, label: c.label });
  }
  return { kind: "candidates", placeId: v.place_id, revision: v.revision, candidates, attribution: v.attribution };
}
function decodeConfirm(raw: unknown, placeId: string): PlaceConfirmResult | null {
  const v = unwrap(raw);
  if (!v || v.place_id !== placeId || !revision(v.revision) || v.status !== "confirmed" || !precision(v.precision)
    || !optionalText(v.label) || typeof v.provider_eligible !== "boolean" || !optionalText(v.attribution)) return null;
  return { kind: "confirmed", placeId, revision: v.revision, precision: v.precision, label: v.label, providerEligible: v.provider_eligible, attribution: v.attribution };
}

function decodeOwn(raw: unknown): PlaceOwnResult | null {
  const v = unwrap(raw);
  if (!v || !text(v.typed_text)) return null;
  if (v.place === null) return { kind: "ready", typedText: v.typed_text, place: null };
  if (!object(v.place) || !uuid(v.place.place_id)) return null;
  if (v.place.status === "confirmed") {
    const confirmed = decodeConfirm({ value: v.place }, v.place.place_id);
    return confirmed?.kind === "confirmed" ? { kind: "ready", typedText: v.typed_text, place: confirmed } : null;
  }
  if (v.place.status === "needs_checking") return text(v.place.label) ? { kind: "ready", typedText: v.typed_text, place: { kind: "needs_checking", label: v.place.label } } : null;
  return v.place.status === "candidates" ? { kind: "ready", typedText: v.typed_text, place: { kind: "unconfirmed" } } : null;
}

export function createPlaceCheckSource(options: PlaceCheckTransport): PlaceCheckSource {
  const send = options.fetcher ?? fetch;
  async function post<T extends { kind: string }>(url: string, body: unknown, decode: (raw: unknown) => T | null): Promise<T | { kind: "denied" | "unavailable" | "refused" }> {
    const ward = options.currentWard(), generation = options.currentSessionGeneration();
    const current = () => !options.lifecycleSignal.aborted && options.currentWard() === ward && options.currentSessionGeneration() === generation;
    if (!ward || !generation || !current()) return { kind: "denied" };
    try {
      const csrf = await options.csrf(options.lifecycleSignal);
      // Checked before the send: an address must never go out under a replaced session.
      if (!current()) return { kind: "denied" };
      if (!csrf) return { kind: "unavailable" };
      const response = await send(url, { method: "POST", credentials: "same-origin", cache: "no-store", redirect: "error",
        signal: options.lifecycleSignal, headers: { "content-type": "application/json", "x-seats-ward": ward, "x-seats-csrf": csrf },
        body: JSON.stringify(body) });
      if (!current() || [401, 403, 404].includes(response.status)) return { kind: "denied" };
      if (response.status === 422) return { kind: "refused" };
      if (!response.ok) return { kind: "unavailable" };
      const raw: unknown = await response.json();
      if (!current()) return { kind: "denied" };
      return decode(raw) ?? { kind: "unavailable" };
    } catch { return { kind: current() ? "unavailable" : "denied" }; }
  }
  return {
    async own(target) {
      const ward = options.currentWard(), generation = options.currentSessionGeneration();
      const current = () => !options.lifecycleSignal.aborted && options.currentWard() === ward && options.currentSessionGeneration() === generation;
      if (!ward || !generation || !uuid(target.refId) || !current()) return { kind: "denied" };
      try {
        const response = await send(`/v1/places/own?owner_kind=${target.ownerKind}&ref_id=${encodeURIComponent(target.refId)}`, {
          credentials: "same-origin", cache: "no-store", redirect: "error", signal: options.lifecycleSignal,
          headers: { accept: "application/json", "x-seats-ward": ward } });
        if (!current() || [401, 403].includes(response.status)) return { kind: "denied" };
        if (response.status === 404) return { kind: "absent" };
        if (!response.ok) return { kind: "unavailable" };
        const raw: unknown = await response.json();
        if (!current()) return { kind: "denied" };
        return decodeOwn(raw) ?? { kind: "unavailable" };
      } catch { return { kind: current() ? "unavailable" : "denied" }; }
    },
    check(target) {
      if (!uuid(target.refId)) return Promise.resolve({ kind: "unavailable" });
      return post("/v1/places/candidates", { owner_kind: target.ownerKind, ref_id: target.refId, typed_text: target.typedText }, decodeCheck);
    },
    confirm(placeId, candidateId) {
      if (!uuid(placeId) || !text(candidateId)) return Promise.resolve({ kind: "unavailable" });
      return post(`/v1/places/${encodeURIComponent(placeId)}/confirm`, { candidate_id: candidateId }, raw => decodeConfirm(raw, placeId));
    },
  };
}
