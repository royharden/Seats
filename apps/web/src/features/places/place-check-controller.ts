import type { PlaceCandidateView, PlaceCheckSource, PlaceConfirmResult, PlaceTarget } from "./place-check-source.ts";

export type PlaceCheckState =
  | { kind: "loading" }
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "candidates"; placeId: string; candidates: PlaceCandidateView[]; attribution: string | null; picked: string | null; confirming: boolean; problem: string | null }
  | { kind: "needs_checking"; label: string }
  | { kind: "confirmed"; result: Extract<PlaceConfirmResult, { kind: "confirmed" }> }
  | { kind: "denied" }
  | { kind: "problem"; message: string };

const CHECK_FAILED = "The address could not be checked just now. Nothing you saved has changed. Try again.";
const CONFIRM_FAILED = "The place could not be confirmed just now. Try again, or check the address again.";

/** One saved address, one member. `start()` reads the member's own saved text and the place's
 * current state (no map lookup). The lookup runs only from `check()`, and a confirmation only
 * from `confirm()` after `pick()` named a shown candidate. Without the saved text there is
 * nothing the member could agree to send, so the widget stays hidden. */
export function createPlaceCheckController(source: PlaceCheckSource, target: PlaceTarget, changed: (state: PlaceCheckState) => void) {
  let live = true, sequence = 0, state: PlaceCheckState = { kind: "loading" }, typedText = target.typedText;
  const publish = (next: PlaceCheckState) => { state = next; if (live) changed(next); };
  return {
    current: () => state,
    typedText: () => typedText,
    async start() {
      if (!live || state.kind !== "loading") return;
      const ticket = ++sequence;
      const result = await source.own(target).catch(() => ({ kind: "unavailable" as const }));
      if (!live || ticket !== sequence) return;
      if (result.kind === "denied") { publish({ kind: "denied" }); return; }
      if (result.kind === "ready") typedText = result.typedText;
      if (typedText === undefined) { publish({ kind: "denied" }); return; }
      const place = result.kind === "ready" ? result.place : null;
      publish(place?.kind === "confirmed" ? { kind: "confirmed", result: place }
        : place?.kind === "needs_checking" ? { kind: "needs_checking", label: place.label } : { kind: "idle" });
    },
    async check() {
      if (!live || typedText === undefined || state.kind === "loading" || state.kind === "checking" || (state.kind === "candidates" && state.confirming) || state.kind === "denied") return;
      const ticket = ++sequence; publish({ kind: "checking" });
      const result = await source.check({ ...target, typedText }).catch(() => ({ kind: "unavailable" as const }));
      if (!live || ticket !== sequence) return;
      if (result.kind === "candidates") publish({ kind: "candidates", placeId: result.placeId, candidates: result.candidates,
        attribution: result.attribution, picked: null, confirming: false, problem: null });
      else if (result.kind === "needs_checking") publish({ kind: "needs_checking", label: result.label });
      else if (result.kind === "denied") publish({ kind: "denied" });
      else publish({ kind: "problem", message: result.kind === "refused"
        ? "This address changed since it was saved. Reload and check it again." : CHECK_FAILED });
    },
    pick(candidateId: string) {
      if (!live || state.kind !== "candidates" || state.confirming || !state.candidates.some(c => c.candidateId === candidateId)) return;
      publish({ ...state, picked: candidateId, problem: null });
    },
    async confirm() {
      if (!live || state.kind !== "candidates" || state.confirming || state.picked === null) return;
      const shown = state, ticket = ++sequence; publish({ ...shown, confirming: true, problem: null });
      const result = await source.confirm(shown.placeId, shown.picked!).catch(() => ({ kind: "unavailable" as const }));
      if (!live || ticket !== sequence) return;
      if (result.kind === "confirmed") publish({ kind: "confirmed", result });
      else if (result.kind === "denied") publish({ kind: "denied" });
      else publish({ ...shown, confirming: false, problem: CONFIRM_FAILED });
    },
    dispose() { live = false; ++sequence; },
  };
}
export type PlaceCheckController = ReturnType<typeof createPlaceCheckController>;
