import { createElement as h, Fragment } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import type { StoredRequestView } from "../../../../../packages/domain/demand/src/stored-request-status.ts";
import { currentSession, onSessionChange, sessionGeneration } from "../../shell/session.ts";
import { RequestEntry, type RequestEntryProps } from "./request-entry.tsx";
import { createRequestEntrySource } from "./request-entry-source.ts";
import { createRequestStatusSource } from "./request-status-source.ts";
import { RequestStatus } from "./request-status.tsx";
import { PlaceCheck } from "../places/place-check.tsx";
import { createPlaceCheckSource } from "../places/place-check-source.ts";
import { createRequesterRideController, type RequesterRideState } from "./ride-controller.ts";

/** Foundation supplies reviewed abortable csrfToken and scoped member/event
 * data after authorization. This mounts no server and never appoints a rider. */
export function mountRequesterRide(element: HTMLElement, options: {
  occurrence: RequestEntryProps["occurrence"]; riderId: string; requestId?: string;
  csrf(signal: AbortSignal): Promise<string | null>; onLeaderHelp(): void; onReauthorize(): void;
  onAuthorityLost?(): void;
  /** False when the date takes no new requests (cancelled or no meeting). Default true. */
  allowNewRequest?: boolean;
  /** One line shown above the empty request form only; gone once a request is on screen. */
  entryNote?: string;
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
  const places = createPlaceCheckSource({ currentWard: ward, currentSessionGeneration: generation, lifecycleSignal: abort.signal, csrf: options.csrf, fetcher });
  const status = createRequestStatusSource({ currentWard: ward, currentSessionGeneration: generation, lifecycleSignal: abort.signal, fetcher });
  // One cancel command per intent: the same command id is resent until a server answer resolves it,
  // so an unanswered attempt can never become a second, different cancellation.
  let cancelIntent: { action: "confirm" | "cancel"; requestId: string; version: number; commandId: string } | null = null;
  let cancelBusy = false, cancelMessage = "", last: RequesterRideState = { kind: "entry" };
  async function changeRequest(view: StoredRequestView, action: "confirm" | "cancel") {
    const asked = ward(), askedGeneration = generation();
    if (cancelBusy || !asked || !askedGeneration || abort.signal.aborted) return;
    const current = () => !disposed && !abort.signal.aborted && ward() === asked && generation() === askedGeneration;
    if (cancelIntent && cancelIntent.action !== action) return;
    if (!cancelIntent || cancelIntent.requestId !== view.requestId || cancelIntent.version !== view.version) {
      cancelIntent = { action, requestId: view.requestId, version: view.version, commandId: crypto.randomUUID() };
    }
    const intent = cancelIntent;
    cancelBusy = true; cancelMessage = action === "cancel" ? "Cancelling your request…" : "Confirming your ride…"; render(last);
    let outcome: "cancelled" | "already" | "refused" | "assigned" | "changed" | "uncertain" = "uncertain";
    try {
      const csrf = await options.csrf(abort.signal);
      if (!current()) return;
      if (!csrf) { cancelIntent = null; outcome = "refused"; }
      else {
        const response = await fetcher(`/v1/demand/requests/${encodeURIComponent(intent.requestId)}/${action}`, { method: "POST",
          credentials: "same-origin", cache: "no-store", redirect: "error", signal: abort.signal,
          headers: { "content-type": "application/json", "x-seats-ward": asked, "x-seats-csrf": csrf },
          body: JSON.stringify({ command_id: intent.commandId, tenant_context: asked, expected_version: intent.version, payload: { request_id: intent.requestId } }) });
        const body: unknown = await response.json().catch(() => null);
        if (!current()) return;
        const family = body && typeof body === "object" ? (body as { family?: unknown }).family : null;
        const reason = body && typeof body === "object" ? (body as { reason?: unknown }).reason : null;
        if (response.ok && (family === "committed" || family === "already_applied")) outcome = "cancelled";
        else if (response.status >= 500 || response.ok) outcome = "uncertain";
        else outcome = reason === "leg_already_assigned" ? "assigned" : reason === "request_already_cancelled" ? "already" : family === "version_conflict" ? "changed" : "refused";
        if (outcome !== "uncertain") cancelIntent = null;
      }
    } catch { outcome = "uncertain"; }
    finally {
      cancelBusy = false;
      if (current()) {
        cancelMessage = outcome === "cancelled" ? (action === "cancel" ? "Your ride request is cancelled." : "You confirmed your ride.")
          : outcome === "already" ? "This ride request was already cancelled."
          : outcome === "assigned" ? "A ride is already assigned. Ask your leaders to change it."
          : outcome === "changed" ? "This request changed. Check it again before cancelling."
          : outcome === "refused" ? "Your request could not be cancelled. Check it again."
          : "We could not confirm the cancellation. Try again; the same cancellation is resent.";
        if (action === "confirm" && outcome !== "cancelled") cancelMessage = outcome === "uncertain"
          ? "Confirmation is uncertain. Retry the same confirmation." : "The ride could not be confirmed. Refresh your request.";
        if (outcome === "uncertain") render(last); else void controller.refresh();
      }
    }
  }
  function render(state: RequesterRideState) {
    if (disposed) return;
    last = state;
    const content = state.kind === "entry" ? h(Fragment, null, options.entryNote ? h("p", null, options.entryNote) : null,
      h(RequestEntry, { occurrence: options.occurrence, riderId: options.riderId, source, onCommitted: id => { void controller.open(id); } }))
      : h(Fragment, null, h(RequestStatus, { state, onRefresh: state.kind === "denied" ? options.onReauthorize : () => { void controller.refresh(); }, onLeaderHelp: options.onLeaderHelp,
        cancel: { busy: cancelBusy, message: cancelMessage, cancel: view => { void changeRequest(view, "cancel"); } },
        onConfirm: view => { void changeRequest(view, "confirm"); },
        ...(options.allowNewRequest === false ? {} : { onRequestAgain: () => {
          if (cancelBusy || cancelIntent !== null) return;
          cancelMessage = ""; controller.startOver();
        } }) }),
        // The requester's own saved pickup only, and only while a requested leg is still open.
        state.kind === "ready" && state.view.legs.some(leg => leg.intent === "required" && leg.state !== "cancelled")
          ? h(PlaceCheck, { key: state.view.requestId, source: places,
            target: { ownerKind: "pickup", refId: state.view.requestId, typedText: state.view.pickup.addressLine } }) : null);
    // Clear old private markup synchronously on refresh/denial/logout, including
    // a BFCache page transition; no later read can restore the old generation.
    if (state.kind !== "ready" && state.kind !== "entry") flushSync(() => root.render(content));
    else root.render(content);
  }
  const controller = createRequesterRideController(status, render);
  const clear = () => { abort.abort(); cancelIntent = null; cancelMessage = ""; controller.clear(); };
  const unsubscribe = onSessionChange(clear);
  const view = element.ownerDocument.defaultView;
  view?.addEventListener("pagehide", clear);
  const restore = (event: PageTransitionEvent) => { if (event.persisted) clear(); };
  view?.addEventListener("pageshow", restore);
  if (!ward()) clear(); else if (options.requestId) void controller.open(options.requestId); else render({ kind: "entry" });
  return { clear, hasUncertainIntent: () => source.hasUncertainIntent() || cancelBusy || cancelIntent !== null, refresh: () => controller.refresh(), dispose() {
    disposed = true; abort.abort(); controller.dispose(); unsubscribe();
    view?.removeEventListener("pagehide", clear); view?.removeEventListener("pageshow", restore); root.unmount();
  } };
}
