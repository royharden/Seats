import { createElement as h, useEffect, useSyncExternalStore, type ReactNode } from "react";

export interface ApprovedPerson { readonly personId: string; readonly label: string }
export interface CandidateReply { readonly revision: string; readonly people: readonly ApprovedPerson[] }
export interface SelectionContext {
  /** Server-authenticated ward/session lifecycle key; changes on revocation/logout. */
  readonly key: string;
  readonly access: "allowed" | "loading" | "denied" | "error";
  readonly candidatePersonIds: readonly string[];
}
export interface SelectionSource {
  load(personIds: readonly string[], signal: AbortSignal): Promise<
    { status: "ready"; value: CandidateReply } | { status: "denied" | "error" | "stale" }
  >;
}
export interface SelectionSnapshot {
  readonly status: "loading" | "ready" | "denied" | "error";
  readonly stale: boolean;
  readonly people: readonly ApprovedPerson[];
  readonly personIds: readonly string[];
  readonly revision: string;
}
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
/** Mirrors the server per-call engineering budget; not event/ward policy. */
export const MAX_CANDIDATE_IDS_PER_RESOLUTION = 200;
const bounded = (c: SelectionContext) => Array.isArray(c.candidatePersonIds)
  && c.candidatePersonIds.length <= MAX_CANDIDATE_IDS_PER_RESOLUTION;
const empty = (status: SelectionSnapshot["status"], stale = false): SelectionSnapshot =>
  Object.freeze({ status, stale, people: Object.freeze([]), personIds: Object.freeze([]), revision: "" });
const serverSnapshot = empty("loading");
const contextKey = (c: SelectionContext) => bounded(c)
  ? JSON.stringify([c.key, c.access, [...c.candidatePersonIds].sort()]) : "invalid-candidate-batch";

/** In-memory only. The host must synchronize authority changes, not retain a
 * cached roster after a failed reauthorization. Responses are generation fenced. */
export function createApprovedPersonSelection(source: SelectionSource) {
  let context: SelectionContext | null = null, generation = 0;
  let snapshot = empty("loading"), pending: AbortController | null = null;
  const listeners = new Set<() => void>();
  const publish = (next: SelectionSnapshot) => { snapshot = next; for (const notify of listeners) notify(); };
  function clear(status: SelectionSnapshot["status"], stale = false) {
    generation++; pending?.abort(); pending = null; publish(empty(status, stale));
  }
  async function reload() {
    if (!context || context.access !== "allowed") return;
    if (!bounded(context)) { clear("error"); return; }
    const captured = context, ids = [...captured.candidatePersonIds];
    clear("loading"); const mine = generation, request = new AbortController(); pending = request;
    if (!captured.key || ids.some(id => !uuid.test(id)) || new Set(ids).size !== ids.length) { clear("error"); return; }
    try {
      const result = await source.load(Object.freeze(ids), request.signal);
      if (mine !== generation || request.signal.aborted) return;
      if (result.status !== "ready") { clear(result.status === "denied" ? "denied" : "error", result.status === "stale"); return; }
      const value = result.value;
      if (!value || typeof value.revision !== "string" || !value.revision || !Array.isArray(value.people)
        || value.people.length > MAX_CANDIDATE_IDS_PER_RESOLUTION
        || value.people.length !== ids.length || new Set(value.people.map(p => p.personId)).size !== ids.length
        || value.people.some(p => !ids.includes(p.personId) || typeof p.label !== "string" || !p.label.trim())) {
        clear("error"); return;
      }
      pending = null;
      publish(Object.freeze({ status: "ready", stale: false,
        people: Object.freeze(value.people.map(p => Object.freeze({ personId: p.personId, label: p.label }))),
        personIds: Object.freeze([]), revision: value.revision }));
    } catch { if (mine === generation && !request.signal.aborted) clear("error"); }
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(notify: () => void) { listeners.add(notify); return () => { listeners.delete(notify); }; },
    matches(c: SelectionContext) { return bounded(c) && context !== null && contextKey(context) === contextKey(c); },
    synchronize(c: SelectionContext) {
      if (!bounded(c)) { context = null; clear("error"); return; }
      if (context !== null && contextKey(context) === contextKey(c)) return;
      context = Object.freeze({ ...c, candidatePersonIds: Object.freeze([...c.candidatePersonIds]) });
      clear(c.access === "allowed" ? "loading" : c.access); if (c.access === "allowed") void reload();
    },
    reload,
    choose(personId: string, selected: boolean) {
      if (snapshot.status !== "ready" || !snapshot.people.some(p => p.personId === personId)) return;
      const ids = new Set(snapshot.personIds); if (selected) ids.add(personId); else ids.delete(personId);
      publish(Object.freeze({ ...snapshot, personIds: Object.freeze([...ids].sort()) }));
    },
    invalidate() { context = null; clear("denied"); },
  };
}
export type ApprovedPersonSelection = ReturnType<typeof createApprovedPersonSelection>;

export function ApprovedPersonSelector(p: { snapshot: SelectionSnapshot; disabled: boolean; choose(id: string, selected: boolean): void }): ReactNode {
  const s = p.snapshot;
  if (s.status !== "ready") return h("p", { role: "status" }, s.stale ? "People changed. Reload approved choices before previewing."
    : s.status === "loading" ? "Loading approved choices..." : s.status === "denied" ? "Approved choices are not available."
    : "Approved choices could not be loaded. Reload before continuing.");
  if (s.people.length === 0) return h("p", { role: "status" }, "No approved choices are available for this selection.");
  return h("fieldset", { disabled: p.disabled }, h("legend", null, "People invited to this event"),
    h("p", null, "Choose approved accounts. Selection does not grant permission to arrange rides for another person."),
    ...s.people.map(person => h("label", { key: person.personId, style: { display: "block" } },
      h("input", { type: "checkbox", checked: s.personIds.includes(person.personId),
        onChange: (event: { currentTarget: { checked: boolean } }) => { if (!p.disabled) p.choose(person.personId, event.currentTarget.checked); } }), person.label)),
    h("p", { role: "status" }, `${s.personIds.length} selected. Preview the event after changing this selection.`));
}

/** Call in the host that also renders EventForm. Stale-context renders expose no
 * private choices even before the effect clears the controller's old snapshot. */
export function useApprovedPersonSelection(controller: ApprovedPersonSelection, context: SelectionContext) {
  const current = useSyncExternalStore(controller.subscribe, controller.getSnapshot, () => serverSnapshot);
  const key = contextKey(context);
  useEffect(() => { controller.synchronize(context); return () => controller.invalidate(); }, [controller, key]);
  const snapshot = controller.matches(context) ? current : empty(!bounded(context) ? "error" : context.access === "allowed" ? "loading" : context.access);
  return { status: snapshot.status, personIds: snapshot.personIds, revision: snapshot.revision,
    render: (disabled: boolean) => h(ApprovedPersonSelector, { snapshot, disabled, choose: controller.choose }) };
}
