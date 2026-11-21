import { createHistoryController, type HistoryState } from "./controller.ts";
import { historyLines } from "./history-view.ts";
import type { HistoryService } from "./service.ts";

/** Isolated mount; the owning shell supplies service, logout/revocation clearing and leader contact route. */
export function mountHistory(root: HTMLElement, options: { service: HistoryService; onLeaderHelp: () => void }) {
  const doc = root.ownerDocument;
  const element = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string) => {
    const node = doc.createElement(tag); if (text !== undefined) node.textContent = text; return node;
  };
  let controller: ReturnType<typeof createHistoryController>;
  function render(state: Readonly<HistoryState>) {
    const active = doc.activeElement;
    const focusKey = active && root.contains(active) ? active.getAttribute("data-history-focus") : null;
    root.replaceChildren(element("h1", state.screen === "picker" ? "Choose someone to block" : "Ride history"));
    const status = element("p", state.message); status.setAttribute("role", "status"); status.setAttribute("aria-live", "polite"); root.append(status);
    const button = (text: string, action: () => void) => { const node = element("button", text); node.type = "button"; node.dataset.historyFocus = text; node.disabled = state.phase === "loading"; node.addEventListener("click", action); root.append(node); return node; };
    button("Reload ride history", () => { void controller.refresh(state.showEarlier); });
    if (state.phase === "ready" && state.history) {
      const rows = element("ul"); for (const line of historyLines(state.history)) rows.append(element("li", line)); root.append(rows);
      if (state.history.hasEarlier && !state.showEarlier) button("Show earlier", () => { void controller.refresh(true); });
      button("Choose someone to block", () => { void controller.openPicker(); });
      if (state.history.kind === "driver") {
        const panel = element("details"); panel.append(element("summary", "Who sees this?"), element("p", "While you are a member, only you see this list. Leaders and the site administrator have no standing view of your Sundays over time. Former-ward identified access follows the configured retention policy and remains provisional.")); root.append(panel);
      }
    }
    if (state.phase === "ready" && state.picker) {
      if (state.picker.state === "empty") root.append(element("p", state.picker.text));
      else {
        const choices = element("fieldset"); choices.append(element("legend", "Past pairings"));
        for (const row of state.picker.people) {
          const label = element("label"); const radio = element("input"); radio.type = "radio"; radio.name = "past-pairing"; radio.value = row.pairingId;
          radio.checked = state.selected?.pairingId === row.pairingId;
          radio.dataset.historyFocus = row.pairingId;
          radio.addEventListener("change", () => controller.select(row.pairingId));
          label.append(radio, doc.createTextNode(`${row.label} — ${row.sunday}`)); choices.append(label);
        }
        root.append(choices);
        const confirm = button("Confirm block", () => { void controller.confirm(); }); confirm.disabled = !state.selected;
      }
      root.append(element("p", state.picker.leaderRoute));
    }
    button("Ask the ward's leaders", options.onLeaderHelp);
    if (focusKey) Array.from(root.querySelectorAll<HTMLElement>("[data-history-focus]")).find((node) => node.dataset.historyFocus === focusKey)?.focus();
  }
  controller = createHistoryController(options.service, render);
  const view = doc.defaultView; const clear = () => controller.clear();
  const restored = (event: PageTransitionEvent) => { if (event.persisted) clear(); };
  view?.addEventListener("pagehide", clear); view?.addEventListener("pageshow", restored);
  void controller.refresh();
  return { clear, refresh: () => controller.refresh(), dispose() { controller.dispose(); view?.removeEventListener("pagehide", clear); view?.removeEventListener("pageshow", restored); root.replaceChildren(); } };
}
