import type { Picker, PickerPerson } from "../../../../../packages/domain/history/picker.ts";
import type { HistoryData, HistoryService } from "./service.ts";

export const HISTORY_UNAVAILABLE = "Ride history is unavailable. Reload to check current access.";
export const BLOCKED_NOTICE = "This pairing is blocked. Seats cannot recall a number someone already holds.";
export type HistoryState = {
  screen: "history" | "picker";
  phase: "idle" | "loading" | "ready" | "refused" | "unavailable";
  message: string;
  showEarlier: boolean;
  history?: HistoryData;
  picker?: Exclude<Picker, { state: "refused" }>;
  selected?: PickerPerson;
};

/** Copy only visible fields; never retain extra network/source properties in UI state. */
function minimizeHistory(history: HistoryData): HistoryData {
  if (history.kind === "driver") return { kind: "driver", hasEarlier: history.hasEarlier, rows: history.rows.map((row) => ({
    sunday: row.sunday, basis: row.basis, partyCount: row.partyCount,
    releasedByDriver: row.basis === "did-not-count" && row.releasedByDriver === true,
    annotations: row.annotations?.filter((value) => value === "unreported" || value === "driver no-show reported" || value === "annotated") ?? [],
  })) };
  return { kind: "rider", hasEarlier: history.hasEarlier, rows: history.rows.map((row) => ({
    id: row.id, sunday: row.sunday, direction: row.direction, state: row.state, lastShownAt: row.lastShownAt,
    driverFirstName: row.state === "with leaders" ? "" : row.driverFirstName,
    vehicle: row.state === "with leaders" ? "" : row.vehicle,
    pickupAddress: row.state === "with leaders" ? null : row.pickupAddress,
    requestedByName: row.requestedByName ?? null,
  })) };
}

function minimizePicker(picker: Exclude<Picker, { state: "refused" }>): Exclude<Picker, { state: "refused" }> {
  if (picker.state === "empty") return { state: "empty", text: picker.text, search: false, directory: false, leaderRoute: picker.leaderRoute };
  return { state: "list", search: false, directory: false, absentPersonDisclosed: false, leaderRoute: picker.leaderRoute,
    people: picker.people.map((row) => ({ pairingId: row.pairingId, label: row.label, sunday: row.sunday, role: row.role })) };
}

export function createHistoryController(service: HistoryService, changed: (state: Readonly<HistoryState>) => void, nextCommandId: () => string = () => crypto.randomUUID()) {
  let state: HistoryState = { screen: "history", phase: "idle", message: "Load ride history.", showEarlier: false };
  let generation = 0; let live = true; let confirming = false;
  const snapshot = () => structuredClone(state);
  const publish = () => { if (live) changed(snapshot()); };
  const current = (sequence: number) => live && generation === sequence;
  async function run(screen: HistoryState["screen"], showEarlier: boolean, work: (sequence: number) => Promise<void>) {
    if (!live) return;
    const sequence = ++generation;
    // Clear the old rows/picker before every reauthorization, including failures.
    state = { screen, phase: "loading", message: "Checking current access…", showEarlier }; publish();
    try { await work(sequence); }
    catch { if (current(sequence)) state = { screen, phase: "unavailable", message: HISTORY_UNAVAILABLE, showEarlier }; }
    if (current(sequence)) publish();
  }
  publish();
  return {
    get state(): Readonly<HistoryState> { return snapshot(); },
    refresh(showEarlier = false) {
      return run("history", showEarlier, async (sequence) => {
        const result = await service.history({ showEarlier }); if (!current(sequence)) return;
        if (result.outcome !== "allowed") { state = { screen: "history", phase: result.outcome, message: HISTORY_UNAVAILABLE, showEarlier }; return; }
        const history = minimizeHistory(result.history);
        state = { screen: "history", phase: "ready", message: history.rows.length ? "Past rides as last shown." : "No past rides yet. Current rides remain on ride status until Sunday ends.", showEarlier, history };
      });
    },
    openPicker() {
      return run("picker", false, async (sequence) => {
        const result = await service.picker(); if (!current(sequence)) return;
        if (result.state === "refused" || result.state === "unavailable") { state = { screen: "picker", phase: result.state, message: HISTORY_UNAVAILABLE, showEarlier: false }; return; }
        state = { screen: "picker", phase: "ready", message: "Choose a past pairing to block.", showEarlier: false, picker: minimizePicker(result) };
      });
    },
    select(pairingId: string) {
      if (!live || state.phase !== "ready" || state.picker?.state !== "list" || confirming) return;
      const selected = state.picker.people.find((row) => row.pairingId === pairingId);
      state = { ...state, selected: selected ? { ...selected } : undefined }; publish();
    },
    confirm() {
      const selected = state.selected;
      if (!live || confirming || state.phase !== "ready" || !selected) return Promise.resolve();
      confirming = true;
      return run("picker", false, async (sequence) => {
        try {
          const result = await service.block({ pairingId: selected.pairingId, commandId: nextCommandId() });
          if (!current(sequence)) return;
          const success = result.state === "blocked" || result.state === "pending-durable-reconciliation";
          state = { screen: "picker", phase: success ? "ready" : result.state === "refused" ? "refused" : "unavailable", showEarlier: false,
            message: success ? BLOCKED_NOTICE + (result.state === "pending-durable-reconciliation" ? " Durable reconciliation is pending." : "") : HISTORY_UNAVAILABLE };
        } finally { confirming = false; }
      });
    },
    clear() { ++generation; state = { screen: "history", phase: "idle", message: "Reload to check current access.", showEarlier: false }; publish(); },
    dispose() { ++generation; state = { screen: "history", phase: "idle", message: "", showEarlier: false }; live = false; },
  };
}
