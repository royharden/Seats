/** Explicit driver acknowledgment has its own current read, separate from plan metadata/progress. */
export interface AckSelection { occurrenceId: string; assignmentId: string; direction: "outbound" | "return" }
export interface DriverAckView extends AckSelection {
  acknowledged: boolean; acknowledgedAt: string | null;
  context: { tenantId: string; occurrenceId: string; tenantVersion: number; occurrenceRevision: number; inputVersion: number; planRevision: number };
}
export type AckLoad = { kind: "ready"; view: DriverAckView } | { kind: "denied" | "unavailable" };
export type AckWrite = { kind: "acknowledged"; alreadyAcknowledged: boolean; replay: boolean }
  | { kind: "denied" | "unavailable" | "uncertain" | "conflict" | "refused" | "pending" };
export interface AckTransport {
  currentWard(): string | null; currentSessionGeneration(): string | null; lifecycleSignal: AbortSignal;
  csrf(signal: AbortSignal): Promise<string | null>; fetcher?: typeof fetch; newCommandId?: () => string;
}
const uuid = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const integer = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v < 2147483647;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const exact = (v: Record<string, unknown>, keys: string[]) => Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const validSelection = (s: AckSelection) => uuid(s.occurrenceId) && uuid(s.assignmentId) && ["outbound", "return"].includes(s.direction);
const endpoint = (s: AckSelection) => `/v1/dispatch/occurrences/${encodeURIComponent(s.occurrenceId)}/assignments/${encodeURIComponent(s.assignmentId)}/ack`;
function decode(value: unknown, selected: AckSelection, ward: string): DriverAckView | null {
  if (!object(value) || !exact(value, ["assignmentId", "direction", "acknowledged", "acknowledgedAt", "context"])
    || value.assignmentId !== selected.assignmentId || value.direction !== selected.direction || typeof value.acknowledged !== "boolean"
    || (value.acknowledged ? typeof value.acknowledgedAt !== "string" || !Number.isFinite(Date.parse(value.acknowledgedAt)) : value.acknowledgedAt !== null)
    || !object(value.context) || !exact(value.context, ["tenantId", "occurrenceId", "tenantVersion", "occurrenceRevision", "inputVersion", "planRevision"])) return null;
  const c = value.context;
  if (c.tenantId !== ward || c.occurrenceId !== selected.occurrenceId || !integer(c.tenantVersion)
    || !integer(c.occurrenceRevision) || c.occurrenceRevision < 1 || !integer(c.inputVersion) || !integer(c.planRevision) || c.planRevision < 1) return null;
  return { ...selected, acknowledged: value.acknowledged, acknowledgedAt: value.acknowledgedAt as string | null,
    context: { tenantId: ward, occurrenceId: selected.occurrenceId, tenantVersion: c.tenantVersion,
      occurrenceRevision: c.occurrenceRevision, inputVersion: c.inputVersion, planRevision: c.planRevision } };
}
export function createDriverAckSource(options: AckTransport) {
  const send = options.fetcher ?? fetch;
  let reads = new WeakMap<DriverAckView, { generation: string; ward: string; view: DriverAckView }>();
  let intent: { selected: AckSelection; ward: string; generation: string; commandId: string; expectedVersion: number; body: string; uncertain: boolean } | null = null;
  let busy = false;
  const current = (ward: string, generation: string) => !options.lifecycleSignal.aborted && options.currentWard() === ward && options.currentSessionGeneration() === generation;
  const clear = () => { intent = null; reads = new WeakMap(); };
  async function submit(): Promise<AckWrite> {
    if (busy) return { kind: "pending" };
    const active = intent; if (!active || !current(active.ward, active.generation)) { clear(); return { kind: "denied" }; }
    busy = true; let sent = false;
    try {
      const token = await options.csrf(options.lifecycleSignal);
      if (!current(active.ward, active.generation)) { clear(); return { kind: "denied" }; }
      if (!token) { if (!active.uncertain) clear(); return { kind: active.uncertain ? "uncertain" : "unavailable" }; }
      sent = true;
      const response = await send(endpoint(active.selected), { method: "POST", credentials: "same-origin", cache: "no-store", redirect: "error",
        signal: options.lifecycleSignal, headers: { "content-type": "application/json", "x-seats-ward": active.ward, "x-seats-csrf": token }, body: active.body });
      if (!current(active.ward, active.generation)) { clear(); return { kind: "denied" }; }
      if ([401, 403, 404].includes(response.status)) { clear(); return { kind: "denied" }; }
      const raw: unknown = await response.json();
      if (!current(active.ward, active.generation)) { clear(); return { kind: "denied" }; }
      if (response.ok && object(raw) && raw.code === "acknowledged" && raw.family === "acknowledged" && raw.commandId === active.commandId
        && raw.assignmentId === active.selected.assignmentId && raw.direction === active.selected.direction
        && raw.committedVersion === active.expectedVersion + 1 && typeof raw.acknowledgedAt === "string" && Number.isFinite(Date.parse(raw.acknowledgedAt))
        && typeof raw.alreadyAcknowledged === "boolean" && typeof raw.replay === "boolean") {
        clear(); return { kind: "acknowledged", alreadyAcknowledged: raw.alreadyAcknowledged, replay: raw.replay };
      }
      if (response.ok || response.status >= 500 || active.uncertain || !object(raw)) { active.uncertain = true; return { kind: "uncertain" }; }
      clear(); return { kind: response.status === 409 ? "conflict" : "refused" };
    } catch {
      if (!current(active.ward, active.generation)) { clear(); return { kind: "denied" }; }
      if (sent || active.uncertain) { active.uncertain = true; return { kind: "uncertain" }; }
      clear(); return { kind: "unavailable" };
    } finally { busy = false; }
  }
  return {
    clear, hasUncertainIntent: () => intent !== null,
    async load(selected: AckSelection, signal?: AbortSignal): Promise<AckLoad> {
      selected = { ...selected }; const ward = options.currentWard(), generation = options.currentSessionGeneration();
      const valid = () => !!ward && !!generation && current(ward, generation) && !signal?.aborted;
      if (!ward || !generation || !uuid(ward) || !validSelection(selected) || !valid()) return { kind: "denied" };
      try {
        const response = await send(`${endpoint(selected)}?direction=${selected.direction}`, { credentials: "same-origin", cache: "no-store", redirect: "error",
          headers: { accept: "application/json", "x-seats-ward": ward }, signal: signal ? AbortSignal.any([signal, options.lifecycleSignal]) : options.lifecycleSignal });
        if (!valid() || [401, 403, 404].includes(response.status)) return { kind: "denied" };
        if (!response.ok) return { kind: "unavailable" };
        const raw: unknown = await response.json(); if (!valid()) return { kind: "denied" };
        const view = decode(raw, selected, ward); if (!view) return { kind: "unavailable" };
        reads.set(view, { ward, generation, view: structuredClone(view) }); return { kind: "ready", view };
      } catch { return { kind: valid() ? "unavailable" : "denied" }; }
    },
    async acknowledge(view: DriverAckView): Promise<AckWrite> {
      if (busy) return { kind: "pending" }; if (intent) return { kind: "uncertain" };
      const known = reads.get(view), ward = options.currentWard(), generation = options.currentSessionGeneration();
      if (!known || !ward || !generation || known.ward !== ward || known.generation !== generation || !current(ward, generation)) return { kind: "denied" };
      view = known.view; if (view.acknowledged) return { kind: "refused" };
      const commandId = options.newCommandId?.() ?? crypto.randomUUID(); if (!uuid(commandId)) return { kind: "refused" };
      const selected = { occurrenceId: view.occurrenceId, assignmentId: view.assignmentId, direction: view.direction };
      intent = { selected, ward, generation, commandId, expectedVersion: view.context.tenantVersion, uncertain: false,
        body: JSON.stringify({ command_id: commandId, tenant_context: ward, expected_version: view.context.tenantVersion,
          payload: { direction: selected.direction, occurrence_revision: view.context.occurrenceRevision, input_version: view.context.inputVersion, plan_revision: view.context.planRevision } }) };
      return submit();
    },
    retry: submit,
  };
}
export type DriverAckSource = ReturnType<typeof createDriverAckSource>;
