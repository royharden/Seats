import type { DriverPlanState } from "./current-plan-source.ts";
import type { AckLoad, AckSelection, AckWrite, DriverAckSource } from "./ack-source.ts";
export interface DriverAckState {
  kind: "loading" | "ready" | "denied" | "unavailable" | "no_plan";
  legs: { selected: AckSelection; result: AckLoad }[]; command: "idle" | AckWrite["kind"];
}
/** Every selector from metadata must pass the independent current acknowledgment endpoint. */
export function createDriverAckController(source: DriverAckSource, changed: (state: DriverAckState) => void, onAcknowledged: () => void) {
  let live = true, sequence = 0, epoch = 0, pending: AbortController | null = null;
  let selected: AckSelection[] = [], command: DriverAckState["command"] = "idle";
  let state: DriverAckState = { kind: "loading", legs: [], command };
  const publish = (next: DriverAckState) => { state = next; if (live) changed(next); };
  const clear = () => { ++sequence; ++epoch; pending?.abort(); selected = []; source.clear(); command = "idle"; publish({ kind: "denied", legs: [], command }); };
  async function refresh() {
    if (!live || !selected.length) return;
    const ticket = ++sequence; pending?.abort(); const request = pending = new AbortController();
    const keys = selected.map(key => ({ ...key })); publish({ kind: "loading", legs: [], command });
    const legs = await Promise.all(keys.map(async key => {
      let result: AckLoad;
      try { result = await source.load(key, request.signal); }
      catch { result = { kind: "unavailable" }; }
      return { selected: key, result };
    }));
    if (!live || ticket !== sequence || request.signal.aborted) return;
    if (legs.some(leg => leg.result.kind === "denied")) { clear(); return; }
    publish({ kind: legs.every(leg => leg.result.kind === "unavailable") ? "unavailable" : "ready", legs, command });
  }
  async function write(work: () => Promise<AckWrite>) {
    if (!live || command === "pending") return;
    const ticket = epoch; ++sequence; pending?.abort();
    command = "pending"; publish({ ...state, command });
    let result: AckWrite;
    try { result = await work(); }
    catch {
      if (!live || ticket !== epoch) return;
      // Only the source knows whether the exact acknowledgment may have been sent.
      // A rejected promise is never proof of acknowledgment or permission to replace it.
      result = { kind: source.hasUncertainIntent() ? "uncertain" : "unavailable" };
    }
    if (!live || ticket !== epoch) return;
    if (result.kind === "denied") { clear(); return; }
    // A read begun during the command may still contain pre-command revisions.
    // Fence its settlement as well; later explicit refresh keeps the source intent.
    ++sequence; pending?.abort();
    command = result.kind; publish({ kind: "unavailable", legs: [], command });
    if (result.kind === "acknowledged") onAcknowledged();
    if (result.kind !== "uncertain") await refresh();
  }
  return {
    clear, refresh,
    async planChanged(plan: DriverPlanState) {
      if (!live) return; ++sequence; pending?.abort(); selected = [];
      if (plan.kind === "denied") { clear(); return; }
      if (plan.kind !== "ready") { publish({ kind: plan.kind, legs: [], command }); return; }
      if (plan.view.plan.kind !== "published" || !plan.view.plan.legs.length) { publish({ kind: "no_plan", legs: [], command }); return; }
      selected = plan.view.plan.legs.map(leg => ({ occurrenceId: plan.view.occurrenceId, assignmentId: leg.assignmentId, direction: leg.direction }));
      await refresh();
    },
    async acknowledge(key: AckSelection) {
      if (command === "pending" || source.hasUncertainIntent()) return;
      const leg = state.legs.find(leg => leg.selected.occurrenceId === key.occurrenceId && leg.selected.assignmentId === key.assignmentId && leg.selected.direction === key.direction);
      if (state.kind !== "ready" || leg?.result.kind !== "ready" || leg.result.view.acknowledged) return;
      const view = leg.result.view; await write(() => source.acknowledge(view));
    },
    retry: () => write(() => source.retry()),
    dispose() { live = false; ++sequence; ++epoch; pending?.abort(); selected = []; source.clear(); },
  };
}
