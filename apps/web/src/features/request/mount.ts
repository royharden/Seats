import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { currentSession, onSessionChange, sessionGeneration } from "../../shell/session.ts";
import { RequestEntry, type RequestEntryProps } from "./request-entry.tsx";
import { createRequestEntrySource } from "./request-entry-source.ts";
import { createRequestStatusSource } from "./request-status-source.ts";
import { RequestStatus } from "./request-status.tsx";
import { createRequesterRideController, type RequesterRideState } from "./ride-controller.ts";

/** Foundation supplies reviewed abortable csrfToken and scoped member/event
 * data after authorization. This mounts no server and never appoints a rider. */
export function mountRequesterRide(element: HTMLElement, options: {
  occurrence: RequestEntryProps["occurrence"]; riderId: string; requestId?: string;
  csrf(signal: AbortSignal): Promise<string | null>; onLeaderHelp(): void; onReauthorize(): void;
  onAuthorityLost?(): void;
}) {
  const root = createRoot(element), abort = new AbortController();
  let disposed = false;
  const ward = () => { const session = currentSession(); return session.signedIn ? session.tenantId : null; };
  const generation = () => currentSession().signedIn ? String(sessionGeneration()) : null;
  const fetcher: typeof fetch = async (input, init) => {
    const askedIn = sessionGeneration();
    const response = await fetch(input, init);
    if (!abort.signal.aborted && !disposed && askedIn === sessionGeneration() && [401, 403].includes(response.status)) {
      clear(); options.onAuthorityLost?.();
    }
    return response;
  };
  const source = createRequestEntrySource({ currentWard: ward, currentSessionGeneration: generation,
    lifecycleSignal: abort.signal, csrf: options.csrf, fetcher });
  const status = createRequestStatusSource({ currentWard: ward, currentSessionGeneration: generation, lifecycleSignal: abort.signal, fetcher });
  function render(state: RequesterRideState) {
    if (disposed) return;
    const content = state.kind === "entry" ? h(RequestEntry, { occurrence: options.occurrence, riderId: options.riderId, source,
      onCommitted: id => { void controller.open(id); } })
      : h(RequestStatus, { state, onRefresh: state.kind === "denied" ? options.onReauthorize : () => { void controller.refresh(); }, onLeaderHelp: options.onLeaderHelp });
    // Clear old private markup synchronously on refresh/denial/logout, including
    // a BFCache page transition; no later read can restore the old generation.
    if (state.kind !== "ready" && state.kind !== "entry") flushSync(() => root.render(content));
    else root.render(content);
  }
  const controller = createRequesterRideController(status, render);
  const clear = () => { abort.abort(); controller.clear(); };
  const unsubscribe = onSessionChange(clear);
  const view = element.ownerDocument.defaultView;
  view?.addEventListener("pagehide", clear);
  const restore = (event: PageTransitionEvent) => { if (event.persisted) clear(); };
  view?.addEventListener("pageshow", restore);
  if (!ward()) clear(); else if (options.requestId) void controller.open(options.requestId); else render({ kind: "entry" });
  return { clear, hasUncertainIntent: () => source.hasUncertainIntent(), refresh: () => controller.refresh(), dispose() {
    disposed = true; abort.abort(); controller.dispose(); unsubscribe();
    view?.removeEventListener("pagehide", clear); view?.removeEventListener("pageshow", restore); root.unmount();
  } };
}
