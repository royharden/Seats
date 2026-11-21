import type { DriverHistoryRow, HistoryRow } from "../../../../../packages/domain/history/projection.ts";
import type { Picker } from "../../../../../packages/domain/history/picker.ts";

/** Only these already-authorized, minimized rows cross the browser boundary. */
export type RiderHistoryRow = Omit<HistoryRow, "requestedById">;
export type HistoryData =
  | { kind: "rider"; rows: readonly RiderHistoryRow[]; hasEarlier: boolean }
  | { kind: "driver"; rows: readonly DriverHistoryRow[]; hasEarlier: boolean };
export type HistoryRead = { outcome: "allowed"; history: HistoryData } | { outcome: "refused" | "unavailable" };
export type PickerRead = Picker | { state: "unavailable" };
export type BlockResult = { state: "blocked" | "pending-durable-reconciliation" | "refused" | "unavailable" };

/**
 * Bound by the shell to one server-authorized subject or driver service. No role,
 * actor ID, household graph, current clock, claim flag or authority is accepted
 * from this view. HTTP adapters must use no-store and current authorization on
 * every read/command. Confirmation re-resolves the token under the command lock.
 */
export interface HistoryService {
  history(input: { showEarlier: boolean }): Promise<HistoryRead>;
  picker(): Promise<PickerRead>;
  block(input: { pairingId: string; commandId: string }): Promise<BlockResult>;
}
