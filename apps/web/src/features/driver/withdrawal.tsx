import { createElement as h, type ReactElement } from "react";
import type { WithdrawalChoice, WithdrawalState } from "./withdrawal-controller.ts";

export function DriverWithdrawal(props: { state: WithdrawalState; choices: readonly WithdrawalChoice[];
  withdraw(offerId: string): void; retry(): void; refresh(): void }): ReactElement {
  const { state } = props;
  const message = state.kind === "pending" ? "Withdrawing this offer…"
    : state.kind === "uncertain" ? "We could not confirm whether this offer was withdrawn. Keep this screen open and retry the same withdrawal."
      : state.kind === "saved" ? "Offer withdrawn. Checking your current offers."
        : state.kind === "denied" ? "This offer is not available. Recheck community access."
          : state.kind === "refused" ? state.family === "version_conflict"
            ? "Your offers changed. Refresh current offers before choosing again."
            : "This offer could not be withdrawn here. Refresh current offers or ask your community coordinator."
            : "Choose a saved offer to withdraw. The server checks whether it can be withdrawn before publication.";
  return h("section", { "aria-label": "Withdraw an offer" }, h("h2", null, "Withdraw an offer"),
    h("p", { role: "status", "aria-live": "polite" }, message),
    state.kind === "idle" ? props.choices.map((choice, index) => h("button", { type: "button", key: choice.offerId,
      onClick: () => props.withdraw(choice.offerId) }, `Withdraw saved offer ${index + 1} (${choice.legs.map(leg => leg === "outbound" ? "outbound" : "return").join(" and ")})`)) : null,
    state.kind === "uncertain" ? h("button", { type: "button", onClick: props.retry }, "Retry the same withdrawal") : null,
    state.kind === "refused" || state.kind === "saved" ? h("button", { type: "button", onClick: props.refresh }, "Refresh current offers") : null);
}
