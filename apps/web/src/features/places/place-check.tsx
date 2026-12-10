import { createElement as h, useEffect, useState, type ReactElement } from "react";
import { createPlaceCheckController, type PlaceCheckController, type PlaceCheckState } from "./place-check-controller.ts";
import type { PlaceCheckSource, PlaceTarget } from "./place-check-source.ts";

const WORDS = {
  pickup: { heading: "Check your pickup address", saved: "Your saved pickup address", confirmed: "You confirmed where your pickup is." },
  driver_start: { heading: "Check your start point", saved: "Your saved start point", confirmed: "You confirmed where you start from." },
} as const;

/** Pure view. Labels and the attribution line are the server's own strings. */
export function PlaceCheckView({ target, state, check, pick, confirm }: {
  target: PlaceTarget; state: PlaceCheckState; check(): void; pick(candidateId: string): void; confirm(): void;
}): ReactElement | null {
  if (state.kind === "denied" || state.kind === "loading") return null;
  const words = WORDS[target.ownerKind];
  const busy = state.kind === "checking" || (state.kind === "candidates" && state.confirming);
  const attribution = state.kind === "candidates" ? state.attribution : state.kind === "confirmed" ? state.result.attribution : null;
  return h("section", { "aria-label": words.heading }, h("h3", null, words.heading),
    target.typedText !== undefined ? h("p", null, `${words.saved}: ${target.typedText}`) : null,
    state.kind === "confirmed" ? null
      : h("p", null, `Checking is optional. When you press the button, ${words.saved.toLowerCase()} is sent to the address lookup to find it on the map. Nothing is sent before that.`),
    state.kind === "confirmed" ? h("div", null, h("p", { role: "status" }, words.confirmed),
      state.result.label ? h("p", null, state.result.label) : null)
      : h("button", { type: "button", disabled: busy, onClick: check },
        state.kind === "checking" ? "Checking…" : state.kind === "idle" ? "Check this address" : "Check this address again"),
    state.kind === "needs_checking" ? h("p", { role: "status" }, `${state.label}. Your leaders can help place it.`) : null,
    state.kind === "problem" ? h("p", { role: "status" }, state.message) : null,
    state.kind === "candidates" ? h("fieldset", { disabled: state.confirming }, h("legend", null, "Which of these is the right place?"),
      ...state.candidates.map(candidate => h("label", { key: candidate.candidateId, style: { display: "block" } },
        h("input", { type: "radio", name: `place-${target.refId}`, checked: state.picked === candidate.candidateId, onChange: () => pick(candidate.candidateId) }),
        `Map position: ${candidate.mapPositionLabel || "no street name"}`, candidate.label ? ` (${candidate.label})` : "")),
      h("p", null, "If none is right, do not confirm. Your leaders can help place it."),
      h("button", { type: "button", disabled: state.picked === null || state.confirming, onClick: confirm }, state.confirming ? "Confirming…" : "Confirm this place"),
      state.problem ? h("p", { role: "status" }, state.problem) : null) : null,
    attribution ? h("p", null, h("small", null, attribution)) : null);
}

/** Mounted only in the member's own request or offer view, keyed by the saved record. */
export function PlaceCheck({ source, target }: { source: PlaceCheckSource; target: PlaceTarget }): ReactElement | null {
  const [view, setView] = useState<{ controller: PlaceCheckController; state: PlaceCheckState } | null>(null);
  useEffect(() => {
    const controller: PlaceCheckController = createPlaceCheckController(source, target, state => setView({ controller, state }));
    setView({ controller, state: controller.current() });
    void controller.start();
    return () => controller.dispose();
    // A changed saved address is a different place: start again unchecked.
  }, [source, target.ownerKind, target.refId, target.typedText]);
  return h(PlaceCheckView, { target: { ...target, typedText: view?.controller.typedText() }, state: view?.state ?? { kind: "loading" }, check: () => { void view?.controller.check(); },
    pick: id => view?.controller.pick(id), confirm: () => { void view?.controller.confirm(); } });
}
