import { createElement as h, type ReactElement } from "react";
import type { DriverPlanState } from "./current-plan-source.ts";

export function DriverCurrentPlan({ state, reload }: { state: DriverPlanState; reload(): void }): ReactElement {
  const plan = state.kind === "ready" ? state.view.plan : null;
  return h("section", { "aria-label": "Your published ride plan" }, h("h2", null, "Your published ride plan"),
    h("p", { role: "status", "aria-live": "polite" }, state.kind === "loading" ? "Checking your published ride plan…"
      : state.kind === "denied" ? "Your ride plan is not available. Recheck community access."
      : state.kind === "unavailable" ? "Your ride plan could not be checked. No previous details are shown."
      : plan?.kind === "no_plan" ? "No published plan yet. A saved offer is not an assignment."
      : "These are your assignments in the last checked published plan."),
    plan?.kind === "published" ? h("div", null, h("p", null, `Plan revision ${plan.planRevision}.`),
      ...(["outbound", "return"] as const).map(direction => {
        const legs = plan.legs.filter(leg => leg.direction === direction);
        return h("section", { key: direction, "aria-label": direction === "outbound" ? "Outbound assignments" : "Return assignments" },
          h("h3", null, direction === "outbound" ? "Outbound" : "Return"),
          legs.length ? h("ul", null, ...legs.map((leg, index) => h("li", { key: leg.assignmentId },
            `Assignment ${index + 1}: Assigned; ${leg.ackStatus === "acknowledged" ? "acknowledgement recorded" : "not acknowledged"}.`,
            leg.travel ? ` About ${leg.travel.minutes} minutes of driving.` : "")))
            : h("p", null, "No assignment for you on this leg. This says nothing about another driver's assignment."));
      }),
      ...[...new Set(plan.legs.map(leg => leg.travel?.attribution).filter((line): line is string => !!line))]
        .map(line => h("p", { key: line }, h("small", null, `Drive times: ${line}`))),
      h("p", null, "Viewing this plan records no acknowledgement or travel. Contact details, current driving eligibility and text delivery are not shown here.")) : null,
    state.kind !== "denied" ? h("button", { type: "button", disabled: state.kind === "loading", onClick: reload }, "Reload my published plan") : null);
}

/** Each reload erases prior private metadata immediately. Late reads cannot restore it. */
export function createDriverPlanController(load: (signal: AbortSignal) => Promise<DriverPlanState>, changed: (state: DriverPlanState) => void) {
  let live = true, sequence = 0, pending: AbortController | null = null;
  return {
    async refresh() {
      if (!live) return;
      const ticket = ++sequence; pending?.abort(); const request = pending = new AbortController();
      changed({ kind: "loading" });
      let result: DriverPlanState;
      try { result = await load(request.signal); } catch { result = { kind: "unavailable" }; }
      if (live && ticket === sequence && !request.signal.aborted) changed(result);
    },
    clear() { ++sequence; pending?.abort(); if (live) changed({ kind: "denied" }); },
    dispose() { live = false; ++sequence; pending?.abort(); },
  };
}
