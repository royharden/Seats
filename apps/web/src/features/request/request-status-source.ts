import type { StoredRequestView } from "../../../../../packages/domain/demand/src/stored-request-status.ts";
import type { RequestStatusState } from "./request-status.tsx";
import type { RequestEntryTransportOptions } from "./request-entry-source.ts";
const obj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const text = (x: unknown): x is string => typeof x === "string" && x.trim().length > 0;
const uuid = (x: unknown): x is string => text(x) && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(x);
const literal = (x: unknown, allowed: readonly string[]): x is string => typeof x === "string" && allowed.includes(x);
const states = ["awaiting_confirmation", "confirmed", "excluded_no_reply", "late_pending", "assigned", "unmet", "cancelled"];
const words = ["requested", "assigned", "not arranged yet", "with leaders", "not on this week's plan", "cancelled"];
function decode(value: unknown, requestId: string): StoredRequestView | null {
  if (!obj(value) || value.requestId !== requestId || !Number.isSafeInteger(value.version) || Number(value.version) < 1 || !text(value.inputVersion)
    || !obj(value.occurrence) || !uuid(value.occurrence.occurrenceId) || !text(value.occurrence.localDate)
    || !text(value.occurrence.start) || !text(value.occurrence.venue) || typeof value.occurrence.changedSinceRequest !== "boolean"
    || !literal(value.occurrence.status, ["scheduled", "cancelled", "no_meeting"])
    || !Number.isSafeInteger(value.occurrence.revision) || Number(value.occurrence.revision) < 1
    || !obj(value.pickup) || !text(value.pickup.addressLine) || !Array.isArray(value.riders) || value.riders.length === 0
    || !value.riders.every(r => obj(r) && uuid(r.personId) && text(r.displayName) && [null, "yes", "no"].includes(r.answer as string | null))
    || !Array.isArray(value.legs) || value.legs.length !== 2
    || new Set(value.legs.map(l => obj(l) ? l.leg : null)).size !== 2
    || !value.legs.every(l => obj(l) && literal(l.leg, ["outbound", "return"])
      && literal(l.intent, ["required", "declined"]) && (l.state === null || literal(l.state, states))
      && (l.words === null || literal(l.words, words)))) return null;
  return value as unknown as StoredRequestView;
}
/** Fresh read only, no cached private response. Foundation owns session clearing
 * and supplies the same lifecycle callbacks as command consumers. */
export function createRequestStatusSource(options: Pick<RequestEntryTransportOptions,
  "currentWard" | "currentSessionGeneration" | "lifecycleSignal" | "fetcher">) {
  const send = options.fetcher ?? fetch;
  return { async load(requestId: string): Promise<RequestStatusState> {
    const ward = options.currentWard(), generation = options.currentSessionGeneration();
    const current = () => !options.lifecycleSignal.aborted && options.currentWard() === ward && options.currentSessionGeneration() === generation;
    if (!ward || !generation || !uuid(requestId) || !current()) return { kind: "denied" };
    try {
      const response = await send(`/v1/demand/requests/${encodeURIComponent(requestId)}`, { credentials: "same-origin",
        cache: "no-store", redirect: "error", signal: options.lifecycleSignal, headers: { accept: "application/json", "x-seats-ward": ward } });
      if (!current() || [401, 403, 404].includes(response.status)) return { kind: "denied" };
      if (!response.ok) return { kind: "unavailable" };
      const body: unknown = await response.json();
      if (!current()) return { kind: "denied" };
      const view = obj(body) && body.kind === "ready" ? decode(body.view, requestId) : null;
      return view ? { kind: "ready", view } : { kind: "unavailable" };
    } catch { return { kind: current() ? "unavailable" : "denied" }; }
  } };
}
