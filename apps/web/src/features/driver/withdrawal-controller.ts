import type { WithdrawalSource, WithdrawalTarget } from "./withdrawal-source.ts";

export interface WithdrawalChoice extends WithdrawalTarget { legs: readonly ("outbound" | "return")[] }
export type WithdrawalState = { kind: "idle" } | { kind: "pending" | "uncertain" }
  | { kind: "saved" } | { kind: "refused"; family: string } | { kind: "denied" };

/** Only choices from the current own-supply read can start a command. Refreshes
 * cannot replace a possibly-sent target; security clear invalidates late replies. */
export function createWithdrawalController(source: WithdrawalSource, changed: (state: WithdrawalState) => void,
  committed: () => void, canStart: () => boolean = () => true) {
  let choices: WithdrawalChoice[] = [], pinned: WithdrawalTarget | null = null;
  let live = true, busy = false, sequence = 0, state: WithdrawalState = { kind: "idle" };
  const publish = (next: WithdrawalState) => { state = next; changed(next); };
  async function send() {
    if (!live || busy || !pinned) return;
    const target = { ...pinned }, asked = ++sequence;
    busy = true; publish({ kind: "pending" });
    if (!live || asked !== sequence) { busy = false; return; }
    try {
      const result = await source.withdraw(target);
      if (!live || asked !== sequence) return;
      if (result.kind === "saved") {
        pinned = null; choices = []; publish({ kind: "saved" });
        // A refresh failure cannot turn a proved commit into another command.
        try { committed(); } catch { /* Saved state remains explicit. */ }
      } else if (result.kind === "uncertain" || result.kind === "pending" || source.hasUncertainIntent()) {
        publish({ kind: "uncertain" });
      } else {
        pinned = null; choices = [];
        publish(result.family === "forbidden" ? { kind: "denied" } : { kind: "refused", family: result.family });
      }
    } catch {
      if (live && asked === sequence) publish({ kind: "uncertain" });
    } finally { busy = false; }
  }
  return {
    setChoices(value: readonly WithdrawalChoice[]) {
      if (!live || busy || pinned || source.hasUncertainIntent()) return;
      choices = value.map(choice => ({ ...choice, legs: [...choice.legs] }));
      publish({ kind: "idle" });
    },
    async withdraw(offerId: string) {
      if (!live || busy || pinned || source.hasUncertainIntent() || !canStart()) return;
      const choice = choices.find(row => row.offerId === offerId);
      if (!choice) return;
      pinned = { occurrenceId: choice.occurrenceId, offerId: choice.offerId, expectedVersion: choice.expectedVersion };
      await send();
    },
    async retry() { if (state.kind === "uncertain") await send(); },
    clear() { ++sequence; live = false; choices = []; pinned = null; publish({ kind: "denied" }); },
    dispose() { ++sequence; live = false; choices = []; pinned = null; },
  };
}
