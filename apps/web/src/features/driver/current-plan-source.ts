/** Read-only own-driver metadata. No cache, contact projection or command. */
export interface DriverPlanLeg {
  assignmentId: string; direction: "outbound" | "return"; planRevision: string;
  ackStatus: "acknowledged" | "not_acknowledged";
  /** Drive time from a provider record. Absent for a plan built on estimates. */
  travel?: DriverPlanTravel;
}
export interface DriverPlanTravel { minutes: number; provenance: "provider_record"; attribution: string }
export type DriverPlan = { occurrenceId: string; plan:
  | { kind: "no_plan"; planRevision: "0"; inputVersion: string }
  | { kind: "published"; planId: string; planRevision: string; inputVersion: string; legs: DriverPlanLeg[] } };
export type DriverPlanState = { kind: "loading" | "denied" | "unavailable" } | { kind: "ready"; view: DriverPlan };
export interface DriverPlanTransport {
  currentWard(): string | null; currentSessionGeneration(): string | null;
  lifecycleSignal: AbortSignal; fetcher?: typeof fetch;
}
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const exact = (value: Record<string, unknown>, keys: string[]) => Object.keys(value).length === keys.length && keys.every(key => key in value);
const uuid = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const revision = (value: unknown): value is string => typeof value === "string" && /^(0|[1-9]\d*)$/.test(value) && Number.isSafeInteger(Number(value));
/** Present only for a leg planned from provider drive times; a malformed one fails the whole read. */
function decodeTravel(value: unknown): DriverPlanTravel | null {
  if (!object(value) || !exact(value, ["minutes", "provenance", "attribution"]) || value.provenance !== "provider_record"
    || typeof value.minutes !== "number" || !Number.isSafeInteger(value.minutes) || value.minutes < 0 || value.minutes > 1440
    || typeof value.attribution !== "string" || !value.attribution.trim()) return null;
  return { minutes: value.minutes, provenance: "provider_record", attribution: value.attribution };
}
function decode(value: unknown, occurrenceId: string): DriverPlan | null {
  if (!object(value) || !exact(value, ["occurrenceId", "plan"]) || value.occurrenceId !== occurrenceId || !object(value.plan)) return null;
  const plan = value.plan;
  if (!revision(plan.inputVersion) || !revision(plan.planRevision)) return null;
  if (plan.kind === "no_plan") return exact(plan, ["kind", "planRevision", "inputVersion"]) && plan.planRevision === "0"
    ? { occurrenceId, plan: { kind: "no_plan", planRevision: "0", inputVersion: plan.inputVersion } } : null;
  if (plan.kind !== "published" || !exact(plan, ["kind", "planId", "planRevision", "inputVersion", "legs"])
    || !uuid(plan.planId) || plan.planRevision === "0" || !Array.isArray(plan.legs)) return null;
  const legs: DriverPlanLeg[] = [];
  for (const leg of plan.legs) {
    const travel = "travel" in (object(leg) ? leg : {}) ? decodeTravel((leg as Record<string, unknown>).travel) : undefined;
    if (!object(leg) || travel === null || !exact(leg, ["assignmentId", "direction", "planRevision", "ackStatus", ...(travel ? ["travel"] : [])]) || !uuid(leg.assignmentId)
      || (leg.direction !== "outbound" && leg.direction !== "return") || leg.planRevision !== plan.planRevision
      || (leg.ackStatus !== "acknowledged" && leg.ackStatus !== "not_acknowledged") || legs.some(prior => prior.assignmentId === leg.assignmentId)) return null;
    legs.push({ assignmentId: leg.assignmentId, direction: leg.direction, planRevision: plan.planRevision, ackStatus: leg.ackStatus, ...(travel ? { travel } : {}) });
  }
  return { occurrenceId, plan: { kind: "published", planId: plan.planId, planRevision: plan.planRevision, inputVersion: plan.inputVersion, legs } };
}
export function createDriverPlanSource(options: DriverPlanTransport) {
  const send = options.fetcher ?? fetch;
  return { async load(occurrenceId: string, signal?: AbortSignal): Promise<DriverPlanState> {
    const ward = options.currentWard(), generation = options.currentSessionGeneration();
    const current = () => !options.lifecycleSignal.aborted && !signal?.aborted && options.currentWard() === ward && options.currentSessionGeneration() === generation;
    if (!ward || !generation || !uuid(ward) || !uuid(occurrenceId) || !current()) return { kind: "denied" };
    try {
      const response = await send(`/v1/dispatch/occurrences/${encodeURIComponent(occurrenceId)}/driver-plan`, {
        headers: { accept: "application/json", "x-seats-ward": ward }, credentials: "same-origin", cache: "no-store", redirect: "error",
        signal: signal ? AbortSignal.any([signal, options.lifecycleSignal]) : options.lifecycleSignal,
      });
      if (!current() || [401, 403, 404].includes(response.status)) return { kind: "denied" };
      if (!response.ok) return { kind: "unavailable" };
      const body: unknown = await response.json();
      if (!current()) return { kind: "denied" };
      const view = decode(body, occurrenceId);
      return view ? { kind: "ready", view } : { kind: "unavailable" };
    } catch { return { kind: current() ? "unavailable" : "denied" }; }
  } };
}
