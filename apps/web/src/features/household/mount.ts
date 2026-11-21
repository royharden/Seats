import { type AccountClient, type FactPatch, type PersonFacts } from "../account/client.ts";
import { createFactsController, type FactsState } from "./controller.ts";

/** Edits one server-authorized household person. The shell chooses the authorized person identifier. */
export function mountHouseholdFacts(root: HTMLElement, options: { client: AccountClient; personId: string; onSaved?: (facts: PersonFacts) => void }) {
  const doc = root.ownerDocument;
  const element = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string) => {
    const node = doc.createElement(tag); if (text) node.textContent = text; return node;
  };
  let controller: ReturnType<typeof createFactsController>;
  function render(state: Readonly<FactsState>) {
    root.replaceChildren(element("h1", "Household traveler facts"));
    const status = element("p", state.message); status.setAttribute("role", "status"); status.setAttribute("aria-live", "polite"); root.append(status);
    const reload = element("button", "Reload current facts"); reload.disabled = state.busy; reload.addEventListener("click", () => { void controller.refresh(); }); root.append(reload);
    if (!state.facts) return;
    const form = element("form");
    const birthLabel = element("label", "Birth date (leave blank if unknown)"); const birth = element("input"); birth.type = "date"; birth.name = "birthDate"; birth.value = state.facts.birthDate ?? ""; birthLabel.append(birth); form.append(birthLabel);
    function select(label: string, name: string, value: string, choices: Array<[string, string]>) {
      const wrapper = element("label", label); const input = element("select"); input.name = name;
      for (const [key, text] of choices) { const option = element("option", text); option.value = key; input.append(option); }
      input.value = value; wrapper.append(input); form.append(wrapper); return input;
    }
    const sex = select("Sex for ride rules", "sex", state.facts.sex, [["unspecified", "Unknown"], ["female", "Female"], ["male", "Male"]]);
    const seat = select("Car seat need", "carSeatNeed", state.facts.carSeatNeed, [["unknown", "Not sure"], ["none", "No car seat needed"], ["needed", "Car seat needed"]]);
    form.append(element("p", "Unknown facts stay unknown. Seats checks each person's ride rules for each segment; saving facts does not approve a ride."));
    const submit = element("button", "Save traveler facts"); submit.type = "submit"; submit.disabled = state.busy; form.append(submit);
    form.addEventListener("submit", (event) => {
      event.preventDefault(); if (!form.reportValidity()) return;
      const patch: FactPatch = { birthDate: birth.value || null, sex: sex.value === "unspecified" ? null : sex.value as "female" | "male", carSeatNeed: seat.value === "unknown" ? "not-sure" : seat.value as "none" | "needed" };
      void controller.save(patch).then(() => { if (controller.state.facts && controller.state.message.startsWith("Traveler facts saved.")) options.onSaved?.(controller.state.facts); });
    }); root.append(form);
  }
  controller = createFactsController(options.client, options.personId, render);
  const view = doc.defaultView; const clear = () => controller.clear();
  const restore = (event: PageTransitionEvent) => { if (event.persisted) controller.clear(); };
  view?.addEventListener("pagehide", clear); view?.addEventListener("pageshow", restore);
  void controller.refresh();
  return { clear, refresh: () => controller.refresh(), dispose() { controller.dispose(); view?.removeEventListener("pagehide", clear); view?.removeEventListener("pageshow", restore); root.replaceChildren(); } };
}
