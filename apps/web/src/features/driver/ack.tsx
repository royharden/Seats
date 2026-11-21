import { createElement as h, type ReactElement } from "react";
import type { AckSelection } from "./ack-source.ts";
import type { DriverAckState } from "./ack-controller.ts";
export { createDriverAckController, type DriverAckState } from "./ack-controller.ts";
export function DriverAcknowledgment({ state, acknowledge, retry, reload }: {
  state: DriverAckState; acknowledge(selected: AckSelection): void; retry(): void; reload(): void;
}): ReactElement {
  const busy = state.command === "pending", unknown = state.command === "uncertain";
  const message = unknown ? "We could not confirm the outcome of your acknowledgment. Retry the same acknowledgment to check it; do not make a replacement."
    : busy ? "Recording your acknowledgment…" : state.command === "acknowledged" ? "Your acknowledgment was recorded. Checking the current plan…"
    : state.command === "conflict" ? "The plan changed. Recheck it before acknowledging."
    : state.command === "refused" ? "That acknowledgment was not accepted. Recheck the current plan."
    : state.kind === "denied" ? "Acknowledgment is unavailable. Recheck community access."
    : state.kind === "loading" ? "Checking your current acknowledgment…" : state.kind === "no_plan" ? "No current assigned route to acknowledge."
    : state.kind === "unavailable" ? "Your acknowledgment could not be checked. No previous details are shown."
    : "Acknowledge each current assigned route when you have checked its plan.";
  return h("section", { "aria-label": "Acknowledge your current ride plan" }, h("h2", null, "Acknowledge your current ride plan"),
    h("p", { role: "status", "aria-live": "polite" }, message),
    ...state.legs.map((leg, index) => h("section", { key: `${leg.selected.assignmentId}:${leg.selected.direction}` },
      h("h3", null, `${leg.selected.direction === "outbound" ? "Outbound" : "Return"} assignment ${index + 1}`),
      leg.result.kind !== "ready" ? h("p", null, "This acknowledgment is currently unavailable.")
        : leg.result.view.acknowledged ? h("p", null, "Acknowledgment recorded ", h("time", { dateTime: leg.result.view.acknowledgedAt! }, new Date(leg.result.view.acknowledgedAt!).toLocaleString()))
          : h("button", { type: "button", disabled: busy || unknown, onClick: () => acknowledge(leg.selected) }, `Acknowledge this ${leg.selected.direction === "outbound" ? "outbound" : "return"} plan`))),
    unknown ? h("button", { type: "button", disabled: busy, onClick: retry }, "Retry the same acknowledgment") : null,
    state.kind !== "denied" && state.kind !== "no_plan" ? h("button", { type: "button", disabled: busy || state.kind === "loading", onClick: reload }, "Check current acknowledgment") : null,
    h("p", null, "Viewing the plan, receiving a text and reporting progress do not acknowledge it. An acknowledgment does not report boarding or ride completion, or replace a current route safety check."));
}
