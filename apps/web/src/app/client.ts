export interface AppOccurrence {
  occurrenceId: string; label: string; kind: "sunday" | "one_off"; localDate: string; startLocal: string;
  timezone: string; destination: string; status: "scheduled" | "cancelled" | "no_meeting"; revision: number; inputVersion: string;
}
export type EventAudiencePage = { personIds: string[]; nextAfter: string | null };
export type ReadResult<T> = { kind: "ready"; value: T } | { kind: "denied" | "unavailable" | "invalid" };
export const uuid = (value: unknown): value is string => typeof value === "string"
  && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
export function communityQuestion(url: URL): string | null {
  const values = url.searchParams.getAll("community");
  return values.length === 1 && uuid(values[0]) ? values[0].toLowerCase() : null;
}
export function validRange(from: string, to: string): boolean {
  const date = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value) && !value.startsWith("0000")
    && Number.isFinite(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
  return date(from) && date(to) && from <= to;
}
function decodeOccurrences(value: unknown, kind: AppOccurrence["kind"], from: string, to: string): AppOccurrence[] | null {
  if (!Array.isArray(value) || !value.every(row => object(row) && uuid(row.occurrenceId) && row.occurrenceId === row.occurrenceId.toLowerCase() && text(row.label) && row.kind === kind
    && text(row.localDate) && validRange(row.localDate, row.localDate) && row.localDate >= from && row.localDate <= to && typeof row.startLocal === "string"
    && /^([01]\d|2[0-3]):[0-5]\d$/.test(row.startLocal) && text(row.timezone) && text(row.destination)
    && typeof row.status === "string" && ["scheduled", "cancelled", "no_meeting"].includes(row.status) && Number.isSafeInteger(row.revision)
    && Number(row.revision) > 0 && typeof row.inputVersion === "string" && /^(0|[1-9]\d*)$/.test(row.inputVersion))
    || new Set(value.map(row => row.occurrenceId)).size !== value.length) return null;
  return value as AppOccurrence[];
}

/** Same-origin question-scoped reads. Missing endpoints/storage stay unavailable,
 * never fabricated empty rows, occupancy, permissions or successful roles. */
export function createAppClient(options: { wardId: string; fetcher: typeof fetch; generation(): number; current(): boolean }) {
  // Native browser fetch accepts a bare call, but rejects options as its receiver.
  const fetcher = options.fetcher;
  async function read<T>(path: string, signal: AbortSignal, decode: (value: unknown) => T | null, project = (body: Record<string, unknown>) => body.value): Promise<ReadResult<T>> {
    const generation = options.generation();
    const current = () => !signal.aborted && options.current() && generation === options.generation();
    if (!current()) return { kind: "denied" };
    try {
      const response = await fetcher(path, { headers: { accept: "application/json", "x-seats-ward": options.wardId },
        credentials: "same-origin", cache: "no-store", redirect: "error", signal });
      if (!current() || response.status === 401 || response.status === 403) return { kind: "denied" };
      if (!response.ok) return { kind: "unavailable" };
      const body: unknown = await response.json(); if (!current()) return { kind: "denied" };
      const value = object(body) ? decode(project(body)) : null;
      return value === null ? { kind: "unavailable" } : { kind: "ready", value };
    } catch { return { kind: current() ? "unavailable" : "denied" }; }
  }
  return {
    occurrences(from: string, to: string, signal: AbortSignal): Promise<ReadResult<AppOccurrence[]>> {
      if (!validRange(from, to)) return Promise.resolve({ kind: "invalid" });
      return read(`/v1/demand/occurrences?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`, signal,
        value => decodeOccurrences(value, "sunday", from, to));
    },
    eventOccurrences(from: string, to: string, signal: AbortSignal): Promise<ReadResult<AppOccurrence[]>> {
      if (!validRange(from, to)) return Promise.resolve({ kind: "invalid" });
      return read(`/v1/calendar/events?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`, signal,
        value => decodeOccurrences(value, "one_off", from, to), body => body.family === "events" ? body.events : null);
    },
    eventAudienceCandidates(after: string | null, signal: AbortSignal): Promise<ReadResult<EventAudiencePage>> {
      if (after !== null && !uuid(after)) return Promise.resolve({ kind: "invalid" });
      const query = after === null ? "" : "?after=" + encodeURIComponent(after);
      return read("/v1/calendar/events/audience-candidates" + query, signal, value => {
        if (!object(value) || !Array.isArray(value.personIds) || value.personIds.length > 200
          || !value.personIds.every(id => uuid(id) && id === id.toLowerCase() && (after === null || id > after))
          || new Set(value.personIds).size !== value.personIds.length
          || (value.nextAfter !== null && (!uuid(value.nextAfter) || value.nextAfter !== value.personIds.at(-1)))) return null;
        return { personIds: value.personIds, nextAfter: value.nextAfter };
      });
    },
    /** `open` still ask for a ride; `withdrawn` counts the rider's cancelled requests for this date. */
    ownRequests(occurrenceId: string, signal: AbortSignal): Promise<ReadResult<{ open: string[]; withdrawn: number }>> {
      if (!uuid(occurrenceId)) return Promise.resolve({ kind: "invalid" });
      return read(`/v1/demand/own-requests?occurrenceId=${encodeURIComponent(occurrenceId)}`, signal, value => {
        if (!object(value) || !Array.isArray(value.requestIds) || !value.requestIds.every(uuid)
          || new Set(value.requestIds).size !== value.requestIds.length) return null;
        const all = value.requestIds as string[], open: unknown = value.openRequestIds;
        // The open list is a subset of the full list in the same order; anything else is not an answer.
        if (!Array.isArray(open) || new Set(open).size !== open.length || !open.every(id => all.includes(id as string))) return null;
        return { open: all.filter(id => open.includes(id)), withdrawn: all.length - open.length };
      });
    },
  };
}
