import { createElement as h, type ReactElement } from "react";
import type { StoredRequestView } from "../../../../../packages/domain/demand/src/stored-request-status.ts";

export type RequestStatusState = { kind: "ready"; view: StoredRequestView }
  | { kind: "loading" | "denied" | "unavailable" };
/** Render only a fresh server-authorized projection. Foundation clears/remounts
 * this consumer on session generation change, logout and failed reauthorization.
 * Publication contacts/notice/ack details await D48's scoped as-built projection. */
export function RequestStatus({ state, onRefresh, onLeaderHelp }: {
  state: RequestStatusState; onRefresh(): void; onLeaderHelp(): void;
}): ReactElement {
  if (state.kind !== "ready") return h("section", { "aria-label": "Your ride status" }, h("h2", null, "Your ride status"),
    h("p", { role: "status" }, state.kind === "loading" ? "Checking your current ride…"
      : state.kind === "denied" ? "This ride is not available. Recheck community access."
      : "Your current ride could not be checked. Try again."),
    h("button", { type: "button", onClick: onRefresh }, "Check again"));
  const view = state.view;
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
    h("button", { type: "button", onClick: onRefresh }, "Refresh ride status"));
}
