import type { LegState } from "./results.ts";
export type RiderWord = "requested" | "assigned" | "not arranged yet" | "with leaders" | "not on this week's plan" | "cancelled";
/** Canonical term.rider_words, shared by broad and 0006/0007-only projections. */
export function riderWords(state: LegState | null, withLeaders = false): RiderWord | null {
  switch (state) {
    case null: return null;
    case "awaiting_confirmation": case "confirmed": case "late_pending": return "requested";
    case "assigned": return "assigned";
    case "unmet": return withLeaders ? "with leaders" : "not arranged yet";
    case "excluded_no_reply": return "not on this week's plan";
    case "cancelled": return "cancelled";
  }
}
