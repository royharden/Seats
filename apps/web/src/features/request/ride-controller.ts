import type { RequestStatusState } from "./request-status.tsx";
export type RequesterRideState = { kind: "entry" } | RequestStatusState;
/** Small view coordinator. Authority still belongs to the status API, never to
 * the remembered request ID. Clear/dispose fences every late private read. */
export function createRequesterRideController(source: { load(id: string): Promise<RequestStatusState> },
  changed: (state: RequesterRideState) => void) {
  let live = true, sequence = 0, requestId: string | null = null;
  let state: RequesterRideState = { kind: "entry" };
  function publish(value: RequesterRideState) { state = value; if (live) changed(value); }
  return {
    get state(): RequesterRideState { return state; },
    async open(id: string) {
      if (!live) return;
      const version = ++sequence; requestId = id; publish({ kind: "loading" });
      try {
        const result = await source.load(id);
        if (live && sequence === version) { if (result.kind === "denied") requestId = null; publish(result); }
      } catch { if (live && sequence === version) publish({ kind: "unavailable" }); }
    },
    refresh() { return requestId ? this.open(requestId) : Promise.resolve(); },
    /** Back to the empty form, for a rider whose request is withdrawn. Forgets the old request. */
    startOver() { if (!live) return; ++sequence; requestId = null; publish({ kind: "entry" }); },
    clear() { ++sequence; requestId = null; publish({ kind: "denied" }); },
    dispose() { ++sequence; live = false; requestId = null; state = { kind: "denied" }; },
  };
}
