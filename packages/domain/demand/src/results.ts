/** Typed result families from the command contract. A body reveals only what the actor may know. */
export type LegName = "outbound" | "return";
export type LegIntent = "required" | "declined";
export type LegState =
  | "awaiting_confirmation"
  | "confirmed"
  | "excluded_no_reply"
  | "late_pending"
  | "assigned"
  | "unmet"
  | "cancelled";
export type ConfirmationPhase = "before_ask" | "in_window" | "after_close" | "after_resolve_cutoff" | "standing";

export interface LegSummary {
  leg: LegName;
  intent: LegIntent;
  state: LegState | null;
}

export type DemandResult =
  | {
      family: "committed";
      commandId: string;
      requestId: string;
      committedVersion: number;
      confirmationPhase: ConfirmationPhase;
      legs: LegSummary[];
      outboxId: string;
    }
  | { family: "already_applied"; commandId: string; requestId: string; committedVersion: number }
  | { family: "idempotency_conflict" }
  | { family: "version_conflict"; currentVersion: number }
  | { family: "forbidden" }
  | { family: "missing_fact"; fact: "home_address" }
  /** A named rider already holds that leg on another active request for this Sunday (RV0139 F1). */
  | { family: "known_policy_denial"; reason: "rider_already_on_request"; personIds: string[] }
  | { family: "cutoff_closed"; reason: "new_request_close" | "occurrence_cancelled" | "no_meeting" };

export class DemandPayloadError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(`invalid demand payload: ${issues.join("; ")}`);
    this.name = "DemandPayloadError";
    this.issues = issues;
  }
}
