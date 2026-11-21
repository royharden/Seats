import type { DriverPlanState } from "./current-plan-source.ts";
import type { DriverProgressSource, ProgressAction, ProgressLoad, ProgressSelection, ProgressWrite } from "./progress-source.ts";

export interface ProgressPanelState {
  kind: "loading" | "ready" | "denied" | "unavailable" | "no_plan";
  legs: { selected: ProgressSelection; result: ProgressLoad }[];
  command: "idle" | ProgressWrite["kind"];
}
/** A plan supplies selectors only. Every action needs a separate genuine progress read. */
export function createDriverProgressController(source: DriverProgressSource, changed: (state: ProgressPanelState) => void) {
  let live = true, sequence = 0, authorityEpoch = 0, pending: AbortController | null = null;
  let selected: ProgressSelection[] = [], command: ProgressPanelState["command"] = "idle";
  let state: ProgressPanelState = { kind: "loading", legs: [], command };
  const publish = (next: ProgressPanelState) => { state = next; if (live) changed(next); };
  const clear = () => {
    ++sequence; ++authorityEpoch; pending?.abort(); selected = []; source.clear(); command = "idle";
    publish({ kind: "denied", legs: [], command });
  };
  async function refresh() {
    if (!live || !selected.length) return;
    const ticket = ++sequence; pending?.abort(); const request = pending = new AbortController();
    const keys = selected.map(s => ({ ...s })); publish({ kind: "loading", legs: [], command });
    const legs = await Promise.all(keys.map(async key => {
      let result: ProgressLoad;
      try { result = await source.load(key, request.signal); }
      catch { result = { kind: "unavailable" }; }
      return { selected: key, result };
    }));
    if (!live || ticket !== sequence || request.signal.aborted) return;
    if (legs.some(leg => leg.result.kind === "denied")) { clear(); return; }
    publish({ kind: "ready", legs, command });
  }
  async function write(work: () => Promise<ProgressWrite>) {
    if (!live || command === "pending") return;
    const ticket = authorityEpoch; ++sequence; pending?.abort();
    command = "pending"; publish({ ...state, command });
    let result: ProgressWrite;
    try { result = await work(); }
    catch {
      if (!live || ticket !== authorityEpoch) return;
      // The source retains the exact possibly-sent report. Only an explicit
      // retry may resend it; a rejected operation cannot establish success.
      result = { kind: source.hasUncertainIntent() ? "uncertain" : "unavailable" };
    }
    if (!live || ticket !== authorityEpoch) return;
    if (result.kind === "denied") { clear(); return; }
    // Reads begun during the write can still reflect pre-mutation versions.
    // Fence them at settlement too; a later explicit refresh remains allowed.
    ++sequence; pending?.abort();
    command = result.kind;
    // A mutation or lost reply stales all occurrence-level progress/tenant versions.
    publish({ kind: "unavailable", legs: [], command });
    if (result.kind !== "uncertain") await refresh();
  }
  return {
    clear, refresh,
    async planChanged(plan: DriverPlanState) {
      if (!live) return;
      ++sequence; pending?.abort(); selected = [];
      if (plan.kind === "denied") { clear(); return; }
      if (plan.kind !== "ready") { publish({ kind: plan.kind, legs: [], command }); return; }
      if (plan.view.plan.kind !== "published" || !plan.view.plan.legs.length) {
        publish({ kind: "no_plan", legs: [], command }); return;
      }
      selected = plan.view.plan.legs.map(leg => ({ occurrenceId: plan.view.occurrenceId, assignmentId: leg.assignmentId, direction: leg.direction }));
      await refresh();
    },
    async record(key: ProgressSelection, action: ProgressAction) {
      if (command === "pending" || source.hasUncertainIntent()) return;
      const leg = state.legs.find(leg => leg.selected.assignmentId === key.assignmentId && leg.selected.direction === key.direction
        && leg.selected.occurrenceId === key.occurrenceId);
      if (state.kind !== "ready" || leg?.result.kind !== "ready") return;
      const view = leg.result.view; await write(() => source.record(view, action));
    },
    retry: () => write(() => source.retry()),
    dispose() { live = false; ++sequence; ++authorityEpoch; pending?.abort(); selected = []; source.clear(); },
  };
}
