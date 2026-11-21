/** Current assigned-driver observations only. No contact cache or inferred route qualification. */
export type ProgressDirection = "outbound" | "return";
export type PersonProgress = "boarded" | "not_here" | "not_boarded" | "alighted";
export type ProgressAction = { kind: "arrived" | "departed"; stopPosition: number }
  | { kind: PersonProgress; stopPosition: number; personId: string };
export interface ProgressSelection { occurrenceId: string; assignmentId: string; direction: ProgressDirection }
export interface DriverProgressView extends ProgressSelection {
  progressVersion: number;
  context: { tenantId: string; occurrenceId: string; tenantVersion: number; occurrenceRevision: number;
    inputVersion: number; planRevision: number; stopPositions: number[] };
  people: { personId: string; latest: PersonProgress | "unknown"; eventId: string | null }[];
  location: { stopPosition: number; eventId: string } | null;
  /** Separate factual observation; never a boarding state or return release. */
  notHere: { personId: string; stopPosition: number; eventId: string; progressVersion: number; recordedAt: string }[];
}
export type ProgressLoad = { kind: "ready"; view: DriverProgressView } | { kind: "denied" | "unavailable" };
export type ProgressWrite = { kind: "recorded"; replay: boolean } | { kind: "denied" | "unavailable" | "conflict" | "refused" | "uncertain" | "pending" };
export interface ProgressTransport {
  currentWard(): string | null; currentSessionGeneration(): string | null; lifecycleSignal: AbortSignal;
  csrf(signal: AbortSignal): Promise<string | null>; fetcher?: typeof fetch; newCommandId?: () => string;
}
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const exact = (v: Record<string, unknown>, keys: string[]) => Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const uuid = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const integer = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v < 2147483647;
const selectionValid = (s: ProgressSelection) => uuid(s.occurrenceId) && uuid(s.assignmentId) && ["outbound", "return"].includes(s.direction);
const endpoint = (s: ProgressSelection) => `/v1/late/occurrences/${encodeURIComponent(s.occurrenceId)}/assignments/${encodeURIComponent(s.assignmentId)}/progress`;

function decode(value: unknown, selected: ProgressSelection, ward: string): DriverProgressView | null {
  if (!object(value) || !exact(value, ["assignmentId", "direction", "progressVersion", "people", "location", "events", "qualification", "qualifiedBounds", "context"])
    || value.assignmentId !== selected.assignmentId || value.direction !== selected.direction || !integer(value.progressVersion)
    || value.qualification !== "unqualified" || value.qualifiedBounds !== null || !Array.isArray(value.events)
    || !object(value.context) || !exact(value.context, ["tenantId", "occurrenceId", "tenantVersion", "occurrenceRevision", "inputVersion", "planRevision", "stopPositions"])) return null;
  const c = value.context;
  if (c.tenantId !== ward || c.occurrenceId !== selected.occurrenceId || !integer(c.tenantVersion)
    || !integer(c.occurrenceRevision) || c.occurrenceRevision < 1 || !integer(c.inputVersion) || !integer(c.planRevision) || c.planRevision < 1
    || !Array.isArray(c.stopPositions) || c.stopPositions.length === 0 || !Array.isArray(value.people) || !value.people.length) return null;
  const stopPositions = c.stopPositions;
  if (stopPositions.some((p, i) => !integer(p) || (i > 0 && Number(stopPositions[i - 1]) >= p))) return null;
  const people: DriverProgressView["people"] = [];
  for (const person of value.people) {
    if (!object(person) || !exact(person, ["personId", "latest", "eventId"]) || !uuid(person.personId)
      || people.some(p => p.personId === person.personId) || !["boarded", "not_here", "not_boarded", "alighted", "unknown"].includes(String(person.latest))
      || (person.eventId !== null && !uuid(person.eventId)) || (person.latest === "unknown" ? person.eventId !== null : person.eventId === null)) return null;
    people.push({ personId: person.personId, latest: person.latest as PersonProgress | "unknown", eventId: person.eventId });
  }
  const notHere: DriverProgressView["notHere"] = [];
  let previousVersion = -1;
  const commands = new Set<string>();
  for (const event of value.events) {
    if (!object(event) || !exact(event, ["command_id", "actor_id", "kind", "stop_position", "person_id", "progress_version", "recorded_at",
      "occurrence_revision", "input_version", "plan_revision", "authority_revision"])
      || !uuid(event.command_id) || commands.has(event.command_id) || !uuid(event.actor_id)
      || !["arrived", "departed", "boarded", "not_here", "not_boarded", "alighted"].includes(String(event.kind))
      || !integer(event.stop_position) || !stopPositions.includes(event.stop_position)
      || !integer(event.progress_version) || event.progress_version <= previousVersion || event.progress_version > value.progressVersion
      || !integer(event.occurrence_revision) || event.occurrence_revision < 1 || !integer(event.input_version)
      || event.plan_revision !== c.planRevision || typeof event.authority_revision !== "string" || !/^[0-9a-f]{64}$/.test(event.authority_revision)
      || typeof event.recorded_at !== "string" || !Number.isFinite(Date.parse(event.recorded_at))
      || (["arrived", "departed"].includes(String(event.kind)) ? event.person_id !== null : !people.some(p => p.personId === event.person_id))) return null;
    commands.add(event.command_id); previousVersion = event.progress_version;
    if (event.kind === "not_here") {
      const old = notHere.findIndex(e => e.personId === event.person_id && e.stopPosition === event.stop_position);
      if (old >= 0) notHere.splice(old, 1);
      notHere.push({ personId: String(event.person_id), stopPosition: event.stop_position, eventId: event.command_id,
        progressVersion: event.progress_version, recordedAt: event.recorded_at });
    }
  }
  const location = value.location;
  if (location !== null && (!object(location) || !exact(location, ["stopPosition", "eventId"])
    || !integer(location.stopPosition) || !c.stopPositions.includes(location.stopPosition) || !uuid(location.eventId))) return null;
  return { ...selected, progressVersion: value.progressVersion, context: { tenantId: ward, occurrenceId: selected.occurrenceId,
    tenantVersion: c.tenantVersion, occurrenceRevision: c.occurrenceRevision, inputVersion: c.inputVersion,
    planRevision: c.planRevision, stopPositions: [...c.stopPositions] as number[] }, people, notHere,
    location: location === null ? null : { stopPosition: Number(location.stopPosition), eventId: String(location.eventId) } };
}

export function createDriverProgressSource(options: ProgressTransport) {
  const send = options.fetcher ?? fetch;
  let intent: { ward: string; generation: string; selected: ProgressSelection; body: string; commandId: string; progressVersion: number; uncertain: boolean } | null = null;
  let reads = new WeakMap<DriverProgressView, { ward: string; generation: string; view: DriverProgressView }>();
  let busy = false;
  const current = (ward: string, generation: string) => !options.lifecycleSignal.aborted
    && options.currentWard() === ward && options.currentSessionGeneration() === generation;
  const clear = () => { intent = null; reads = new WeakMap(); };
  async function submit(): Promise<ProgressWrite> {
    if (busy) return { kind: "pending" };
    const active = intent;
    if (!active || !current(active.ward, active.generation)) { clear(); return { kind: "denied" }; }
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
      const result: unknown = await response.json();
      if (!current(active.ward, active.generation)) { clear(); return { kind: "denied" }; }
      if (response.ok && object(result) && result.code === "recorded" && result.family === "recorded" && result.commandId === active.commandId
        && result.assignmentId === active.selected.assignmentId && result.direction === active.selected.direction && result.progressVersion === active.progressVersion + 1
        && typeof result.replay === "boolean" && result.requiresRemainingRouteRecheck === true) {
        clear(); return { kind: "recorded", replay: result.replay };
      }
      if (response.status >= 500 || active.uncertain || response.ok || !object(result)) {
        active.uncertain = true; return { kind: "uncertain" };
      }
      clear(); return { kind: response.status === 409 ? "conflict" : "refused" };
    } catch {
      if (!current(active.ward, active.generation)) { clear(); return { kind: "denied" }; }
      if (sent || active.uncertain) { active.uncertain = true; return { kind: "uncertain" }; }
      clear(); return { kind: "unavailable" };
    } finally { busy = false; }
  }
  return {
    clear, hasUncertainIntent: () => intent !== null,
    async load(selected: ProgressSelection, signal?: AbortSignal): Promise<ProgressLoad> {
      selected = { ...selected }; const ward = options.currentWard(), generation = options.currentSessionGeneration();
      const valid = () => !!ward && !!generation && current(ward, generation) && !signal?.aborted;
      if (!ward || !generation || !uuid(ward) || !selectionValid(selected) || !valid()) return { kind: "denied" };
      try {
        const response = await send(`${endpoint(selected)}?direction=${selected.direction}`, { credentials: "same-origin", cache: "no-store", redirect: "error",
          headers: { accept: "application/json", "x-seats-ward": ward }, signal: signal ? AbortSignal.any([signal, options.lifecycleSignal]) : options.lifecycleSignal });
        if (!valid() || [401, 403, 404].includes(response.status)) return { kind: "denied" };
        if (!response.ok) return { kind: "unavailable" };
        const raw: unknown = await response.json(); if (!valid()) return { kind: "denied" };
        const view = decode(raw, selected, ward);
        if (!view) return { kind: "unavailable" };
        reads.set(view, { ward, generation, view: structuredClone(view) });
        return { kind: "ready", view };
      } catch { return { kind: valid() ? "unavailable" : "denied" }; }
    },
    async record(view: DriverProgressView, action: ProgressAction): Promise<ProgressWrite> {
      if (busy) return { kind: "pending" };
      if (intent) return { kind: "uncertain" }; // only retry() may resend the pinned intent
      const ward = options.currentWard(), generation = options.currentSessionGeneration();
      const read = reads.get(view);
      if (!ward || !generation || !current(ward, generation) || !read || read.ward !== ward || read.generation !== generation) return { kind: "denied" };
      view = read.view; // caller mutations cannot substitute the actual checked read tuple
      if (!selectionValid(view) || !integer(action.stopPosition) || !view.context.stopPositions.includes(action.stopPosition)
        || !("personId" in action ? ["boarded", "not_here", "not_boarded", "alighted"].includes(action.kind)
          && view.people.some(p => p.personId === action.personId) : ["arrived", "departed"].includes(action.kind))) return { kind: "refused" };
      const commandId = options.newCommandId?.() ?? crypto.randomUUID(); if (!uuid(commandId)) return { kind: "refused" };
      const selected = { occurrenceId: view.occurrenceId, assignmentId: view.assignmentId, direction: view.direction };
      const capturedAction = "personId" in action ? { kind: action.kind, stopPosition: action.stopPosition, personId: action.personId }
        : { kind: action.kind, stopPosition: action.stopPosition };
      const payload = { direction: selected.direction, occurrence_revision: view.context.occurrenceRevision, input_version: view.context.inputVersion,
        progress_version: view.progressVersion, plan_revision: view.context.planRevision, action: capturedAction };
      intent = { ward, generation, selected, commandId, progressVersion: view.progressVersion, uncertain: false,
        body: JSON.stringify({ command_id: commandId, tenant_context: ward, expected_version: view.context.tenantVersion, payload }) };
      return submit();
    },
    retry: submit,
  };
}
export type DriverProgressSource = ReturnType<typeof createDriverProgressSource>;
