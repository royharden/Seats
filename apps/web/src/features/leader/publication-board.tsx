import { useEffect, useState } from "react";
import type { LeaderPublicationClient } from "./publication-client.ts";
import { createLeaderPublicationController, type LeaderPublicationState } from "./publication-controller.ts";
import { onSessionChange } from "../../shell/session.ts";

/** Foundation must change accessKey on session/ward/occurrence/role loss. No private cache. */
export function LeaderPublicationBoard({ client, accessKey }: { client: LeaderPublicationClient; accessKey: string }) {
  const [view, setView] = useState<{ key: string; state: LeaderPublicationState; controller: ReturnType<typeof createLeaderPublicationController> } | null>(null);
  useEffect(() => {
    const controller = createLeaderPublicationController(client, state => setView({ key: accessKey, state, controller }));
    const erase = () => controller.clear();
    const unsubscribe=onSessionChange(erase);
    window.addEventListener("pagehide", erase); window.addEventListener("pageshow", erase);
    void controller.refresh();
    return () => { unsubscribe();window.removeEventListener("pagehide", erase); window.removeEventListener("pageshow", erase); controller.dispose(); };
  }, [client, accessKey]);
  return <LeaderPublicationView state={view?.key === accessKey ? view.state : { busy: true, phase: "loading", message: "Checking current leader access…" }}
    refresh={() => { void view?.controller.refresh(); }} prepare={() => { void view?.controller.prepare(); }} publish={() => { void view?.controller.publish(); }} />;
}

export function LeaderPublicationView({ state, refresh, prepare, publish }: { state: LeaderPublicationState; refresh(): void; prepare(): void; publish(): void }) {
  const plan = state.current?.publication;
  return <section aria-label="Leader ride plan" style={{ maxWidth: "55rem", padding: "1rem", overflowWrap: "anywhere" }}>
    <h1>Leader ride plan</h1><p role="status" aria-live="polite">{state.message}</p>
    <p>Outbound and return are separate promises. Publishing does not confirm text delivery or a driver's acknowledgement.</p>
    <button type="button" disabled={state.busy} onClick={refresh}>Reload current plan</button>{" "}
    <button type="button" disabled={state.busy || !state.current || state.phase === "uncertain"} onClick={prepare}>Prepare validated plan</button>
    {state.prepared && <div><h2>Publication preview</h2><p>{state.prepared.coveredLegs} legs covered; {state.prepared.unmetLegs} legs with leaders.</p>
      <p>Existing assignments may change only after current validation.</p><button type="button" disabled={state.busy} onClick={publish}>Publish this validated plan</button></div>}
    {plan?.kind === "no_plan" && <p>No published plan yet. Saved requests and driver YES answers are not assignments.</p>}
    {plan?.kind === "published" && <><h2>Current assignments</h2>
      {plan.legs.length === 0 ? <p>This published plan has no assigned legs.</p> : <ul>{plan.legs.map((leg, index) => <li key={leg.assignmentId}>
        Assignment {index + 1}: {leg.direction === "outbound" ? "Outbound" : "Return"} — Assigned; driver {leg.ackStatus === "acknowledged" ? "acknowledged" : "not acknowledged"}.
      </li>)}</ul>}
      <h2>With leaders</h2>{plan.unmet.length === 0 ? <p>No unmet legs in this published plan.</p> : <ul>{plan.unmet.map((leg, index) => <li key={leg.legId}>
        Request leg {index + 1}: {leg.legId.endsWith(":return") ? "Return" : leg.legId.endsWith(":outbound") ? "Outbound" : "Direction needs review"} — With leaders. A covered outbound leg does not cover an unmet return.
      </li>)}</ul>}
      <p>Text delivery status is not available in this view. Check the current call list before reporting anyone notified.</p></>}
  </section>;
}
