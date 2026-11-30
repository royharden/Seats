import { createElement as h, useState, type ReactElement } from "react";
import type { StoredRequestView } from "../../../../../packages/domain/demand/src/stored-request-status.ts";

export type RequestStatusState = { kind: "ready"; view: StoredRequestView }
  | { kind: "loading" | "denied" | "unavailable" };
/** What the host knows about a cancellation it sent for this request. */
export interface RequestCancelControl { busy: boolean; message: string; cancel(view: StoredRequestView): void }
/** Render only a fresh server-authorized projection. Foundation clears/remounts
 * this consumer on session generation change, logout and failed reauthorization.
 * Publication contacts/notice/ack details await D48's scoped as-built projection. */
export function RequestStatus({ state, onRefresh, onLeaderHelp, cancel, onRequestAgain, onConfirm }: {
  state: RequestStatusState; onRefresh(): void; onLeaderHelp(): void; cancel?: RequestCancelControl;
  /** Offered only when every requested leg is cancelled: the withdrawn request no longer holds the date. */
  onRequestAgain?(): void;
  onConfirm?(view: StoredRequestView): void;
}): ReactElement {
  const [confirming, setConfirming] = useState(false);
  if (state.kind !== "ready") return h("section", { "aria-label": "Your ride status" }, h("h2", null, "Your ride status"),
    h("p", { role: "status" }, state.kind === "loading" ? "Checking your current ride…"
      : state.kind === "denied" ? "This ride is not available. Recheck community access."
      : "Your current ride could not be checked. Try again."),
    h("button", { type: "button", onClick: onRefresh }, "Check again"));
  const view = state.view;
  const open = view.legs.filter(l => l.intent === "required" && l.state !== "cancelled");
  // Before a plan assigns a leg the requester may withdraw the request; afterwards leaders handle changes.
  const cancellable = !!cancel && open.length > 0 && !view.legs.some(l => l.state === "assigned");
  const withdrawn = open.length === 0 && view.legs.some(l => l.intent === "required");
  return h("section", { "aria-label": "Your ride status" }, h("h2", null, "Your ride status"),
    h("p", null, `${view.occurrence.localDate}, ${view.occurrence.start} — ${view.occurrence.venue}`),
    view.occurrence.changedSinceRequest ? h("p", { role: "status" }, "The Sunday details changed. Recheck your request.") : null,
    h("p", null, `Your pickup: ${view.pickup.addressLine}`),
    ...(["outbound", "return"] as const).map(direction => {
      const leg = view.legs.find(l => l.leg === direction);
      const words = leg?.intent === "declined" ? "not requested"
        : leg?.words ?? "status unavailable — check again";
      return h("section", { key: direction, "aria-label": direction === "outbound" ? "Outbound status" : "Return status" },
        h("h3", null, direction === "outbound" ? "Outbound" : "Return"), h("p", null, words),
        leg?.intent === "required" && ["unmet", "late_pending"].includes(leg.state ?? "")
          ? h("button", { type: "button", onClick: onLeaderHelp }, "Ask leaders for help") : null);
    }),
    h("p", null, "Outbound and return are arranged separately. Assigned does not mean the driver has acknowledged."),
    onConfirm && open.some(leg => leg.state === "awaiting_confirmation")
      ? h("button", {type: "button", disabled: cancel?.busy, onClick: () => onConfirm(view)}, "Confirm I need my requested ride") : null,
    cancel?.message ? h("p", { role: "status", "aria-live": "polite" }, cancel.message) : null,
    cancel && cancellable && !confirming ? h("button", { type: "button", disabled: cancel.busy, onClick: () => setConfirming(true) }, "Cancel this ride request") : null,
    cancel && cancellable && confirming ? h("section", { "aria-label": "Confirm cancelling" },
      h("p", null, open.length === 2 ? "This cancels both your outbound and return ride for this date." : "This cancels your requested ride for this date."),
      h("button", { type: "button", disabled: cancel.busy, onClick: () => { setConfirming(false); cancel.cancel(view); } }, "Yes, cancel my request"),
      h("button", { type: "button", disabled: cancel.busy, onClick: () => setConfirming(false) }, "Keep my request")) : null,
    withdrawn && onRequestAgain ? h("button", { type: "button", disabled: !!cancel?.busy, onClick: onRequestAgain }, "Ask for a ride on this date again") : null,
    h("button", { type: "button", onClick: onRefresh }, "Refresh ride status"));
}
