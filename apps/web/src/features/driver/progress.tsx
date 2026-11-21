import { createElement as h, useState, type ChangeEvent, type ReactElement } from "react";
import type { ProgressPanelState } from "./progress-controller.ts";
import type { DriverProgressView, ProgressAction, ProgressSelection, PersonProgress } from "./progress-source.ts";

const labels: Record<PersonProgress | "unknown", string> = {
  boarded: "Boarded, as reported", not_here: "Not here, as reported", not_boarded: "Not boarded, as reported",
  alighted: "Dropped off, as reported", unknown: "Boarding not reported",
};
export function DriverProgress({ state, record, retry, reload }: {
  state: ProgressPanelState; record(selected: ProgressSelection, action: ProgressAction): void; retry(): void; reload(): void;
}): ReactElement {
  const busy = state.command === "pending", uncertain = state.command === "uncertain";
  const message = state.command === "uncertain" ? "The outcome of your report is unknown. Check again or explicitly retry the same report; do not make a replacement report."
    : state.command === "recorded" ? "Your observation was recorded. Remaining route permission still needs rechecking."
    : state.command === "conflict" ? "The ride changed. Current progress is being rechecked; your report was not confirmed."
    : state.command === "refused" ? "That report was not accepted. Check the current stop and rider state."
    : busy ? "Recording your observation…"
    : state.kind === "denied" ? "Progress is unavailable. Recheck community access."
    : state.kind === "loading" ? "Checking current progress…"
    : state.kind === "no_plan" ? "There is no current assigned leg to report."
    : state.kind === "unavailable" ? "Current progress could not be checked. No previous details are shown."
    : "Report only what you observed on your current assigned leg.";
  return h("section", { "aria-label": "Your ride progress" }, h("h2", null, "Your ride progress"),
    h("p", { role: "status", "aria-live": "polite" }, message),
    ...state.legs.map((leg, index) => {
      const title = `${leg.selected.direction === "outbound" ? "Outbound" : "Return"} assignment ${index + 1}`;
      if (leg.result.kind !== "ready") return h("section", { key: `${leg.selected.assignmentId}:${leg.selected.direction}`, "aria-label": title },
        h("h3", null, title), h("p", null, "This leg's current progress is unavailable. No report controls are shown."));
      return h(ProgressLeg, { key: `${leg.selected.assignmentId}:${leg.selected.direction}`, title, view: leg.result.view,
        busy, uncertain, record: action => record(leg.selected, action) });
    }),
    uncertain ? h("button", { type: "button", disabled: busy, onClick: retry }, "Retry the same report") : null,
    state.kind !== "denied" && state.kind !== "no_plan" ? h("button", { type: "button", disabled: busy || state.kind === "loading", onClick: reload }, "Check current progress") : null,
    h("p", null, "Not here does not mark someone not boarded or release their return. Reports do not acknowledge a plan, prove delivery, complete a ride, or authorize the remaining route."));
}

/** Removed entirely on every refresh/authority loss; no old selectors survive in parent state. */
function ProgressLeg({ title, view, busy, uncertain, record }: {
  title: string; view: DriverProgressView; busy: boolean; uncertain: boolean; record(action: ProgressAction): void;
}): ReactElement {
      const [chosen, choose] = useState(view.location?.stopPosition ?? view.context.stopPositions[0]!);
      const position = view.context.stopPositions.includes(chosen) ? chosen : view.context.stopPositions[0]!;
      const atStop = view.location?.stopPosition === position;
      const button = (text: string, action: ProgressAction, enabled = true) => h("button", {
        type: "button", disabled: busy || uncertain || !enabled, onClick: () => record(action),
      }, text);
      return h("section", { "aria-label": title }, h("h3", null, title),
        h("label", null, "Stop in the current route ", h("select", { value: position, disabled: busy || uncertain,
          onChange: (event: ChangeEvent<HTMLSelectElement>) => choose(Number(event.currentTarget.value)) },
        ...view.context.stopPositions.map(stop => h("option", { key: stop, value: stop }, `Stop ${stop + 1}`)))),
        h("p", null, view.location ? `Arrival reported at stop ${view.location.stopPosition + 1}.` : "No current arrival is reported."),
        button("Arrived at this stop", { kind: "arrived", stopPosition: position }),
        button("Departed this stop", { kind: "departed", stopPosition: position }, atStop),
        ...view.people.map((person, riderIndex) => h("section", { key: person.personId, "aria-label": `Assigned rider ${riderIndex + 1}` },
          h("h4", null, `Assigned rider ${riderIndex + 1}`), h("p", null, labels[person.latest]),
          ...view.notHere.filter(e => e.personId === person.personId).map(e => h("p", { key: e.eventId },
            `Not here, as reported at stop ${e.stopPosition + 1}. This separate observation does not change boarding status.`)),
          button("Boarded", { kind: "boarded", stopPosition: position, personId: person.personId }, atStop && !["boarded", "alighted"].includes(person.latest)),
          button("Not here", { kind: "not_here", stopPosition: position, personId: person.personId }, atStop),
          button("Not boarded", { kind: "not_boarded", stopPosition: position, personId: person.personId }, atStop && !["boarded", "alighted"].includes(person.latest)),
          button("Dropped off", { kind: "alighted", stopPosition: position, personId: person.personId }, atStop && person.latest === "boarded"))),
        h("p", null, "Rider numbers refer only to this checked assigned party. Names and contact details need the separate current assignment card."));
}
