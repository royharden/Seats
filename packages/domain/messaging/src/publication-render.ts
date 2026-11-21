/** Strict wire decoding only; wording stays in the canonical i18n renderers. */
import { PUBLICATION_CANCELLATION_VERSION, renderPublicationCancellation, render, renderDriverAssignment, renderRiderAssignment, segmentCount, type Locale } from "@seats/i18n";

const name = (v: unknown): v is string => typeof v === "string" && /^[\p{L}][\p{L}'’ -]{0,59}$/u.test(v);
const time = (v: unknown): boolean => typeof v === "string" && /^(?:[01]?\d|2[0-3]):[0-5]\d(?: ?[AP]M)?$/i.test(v);
const displayTime = (v: unknown): v is string => typeof v === "string" && (time(v) || (v.split(/\s*[–-]\s*/).length === 2 && v.split(/\s*[–-]\s*/).every(time)));
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const keys = (p: Record<string, unknown>, expected: string[]) => Object.keys(p).length === expected.length && expected.every(k => Object.hasOwn(p, k));
export const assignmentTemplate = (id: string) => id === "driver-assignment.v1" || id === "rider-assignment.v1";
/** Check the ORIGINAL runtime value before any caller/SQL DTO spread can normalize it. */
export function publicationParamsValid(value: unknown): value is Record<string, string | number> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  return Reflect.ownKeys(value).every(key => typeof key === "string" && Object.prototype.propertyIsEnumerable.call(value, key)
    && (typeof (value as Record<string, unknown>)[key] === "string"
      || (typeof (value as Record<string, unknown>)[key] === "number" && Number.isFinite((value as Record<string, unknown>)[key]))));
}
/** New canonical publication notices use this contract, not the generic event catalogue version. */
export function publicationTemplateVersion(templateId: string): number | null {
  return templateId === "cancellation" ? PUBLICATION_CANCELLATION_VERSION : assignmentTemplate(templateId) ? 1 : null;
}
export function renderPublicationMessage(templateId: string, locale: Locale, params: Record<string, string | number>, publicBaseUrl?: string, requestedVersion?: number) {
  if (typeof locale !== "string" || !["en", "es", "pt-BR"].includes(locale) || !publicationParamsValid(params)) return null;
  if (templateId === "cancellation") {
    // Queued versions have distinct meaning. Never reinterpret an old event as a ride correction.
    if (requestedVersion === PUBLICATION_CANCELLATION_VERSION) return renderPublicationCancellation(locale, params);
    if (requestedVersion !== 1) return null;
    return render(templateId, locale, params);
  }
  if (!assignmentTemplate(templateId)) {
    const result = render(templateId, locale, params);
    return result && (requestedVersion === undefined || requestedVersion === result.version) ? result : null;
  }
  if (requestedVersion !== undefined && requestedVersion !== 1) return null;
  if (params.leg !== "outbound" && params.leg !== "return") return null;
  try {
    if (templateId === "driver-assignment.v1") {
      if (!publicBaseUrl) return null;
      const base = new URL(publicBaseUrl);
      if (!["https:", "http:"].includes(base.protocol) || base.username || base.password || base.search || base.hash
        || base.pathname !== "/") return null;
      const signInUrl = new URL("/app", base).href;
      if (!keys(params, ["firstNames", "stops", "signInUrl", "leg"]) || params.signInUrl !== signInUrl
        || typeof params.firstNames !== "string" || typeof params.stops !== "string") return null;
      const names: unknown = JSON.parse(params.firstNames), stops: unknown = JSON.parse(params.stops);
      if (!Array.isArray(names) || names.length === 0 || !names.every(name)
        || !Array.isArray(stops) || stops.length === 0 || !stops.every(s => object(s)
          && keys(s, ["label", "time"]) && name(s.label) && names.includes(s.label) && displayTime(s.time))
        || names.some(n => !stops.some(s => s.label === n))) return null;
      const result = renderDriverAssignment({ locale, firstNames: names, stops, signInUrl });
      return { ...result, segmentCount: segmentCount(result.text), version: 1 };
    }
    if (!keys(params, ["driverFirstName", "vehicle", "readyWindow", "leg"]) || !name(params.driverFirstName)
      || typeof params.vehicle !== "string" || !/^[\p{L}\p{N}][\p{L}\p{N} .'-]{0,79}$/u.test(params.vehicle)
      || /\d{7,}/.test(params.vehicle) || typeof params.readyWindow !== "string") return null;
    const window = params.readyWindow.split(/\s*[–-]\s*/);
    if (window.length !== 2 || !window.every(time)) return null;
    const result = renderRiderAssignment({ locale, driverFirstName: params.driverFirstName,
      vehicle: params.vehicle, readyWindow: params.readyWindow, leg: params.leg });
    return { ...result, segmentCount: segmentCount(result.text), version: 1 };
  } catch { return null; }
}
