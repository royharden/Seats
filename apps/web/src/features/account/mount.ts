import { createAccountClient, type AccountClient, type OwnProfile } from "./client.ts";
import { createEntryController, type EntryState } from "./controller.ts";
import { PARTICIPATION_NOTICE } from "./index.ts";

/** The shell owns navigation. Mounting never appoints a leader or completes role onboarding. */
export function mountAccountEntry(root: HTMLElement, options: {
  wardId: string; client?: AccountClient; onMember?: (profile: OwnProfile) => void;
  householdHref?: string; riderHref?: string; driverHref?: string;
}) {
  const doc = root.ownerDocument;
  const element = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string) => {
    const node = doc.createElement(tag); if (text) node.textContent = text; return node;
  };
  const button = (text: string, action: () => void, disabled = false) => {
    const node = element("button", text); node.type = "button"; node.disabled = disabled; node.addEventListener("click", action); return node;
  };
  function field(form: HTMLFormElement, label: string, name: string, type = "text") {
    const wrapper = element("label", label);
    const input = element("input"); input.name = name; input.type = type; input.required = true;
    input.autocomplete = name === "phone" ? "tel" : name === "code" ? "one-time-code" : "off";
    wrapper.append(input); form.append(wrapper); return input;
  }
  function formSubmit(form: HTMLFormElement, text: string, disabled: boolean, action: () => void) {
    const submit = element("button", text); submit.type = "submit"; submit.disabled = disabled; form.append(submit);
    form.addEventListener("submit", (event) => { event.preventDefault(); if (!disabled && form.reportValidity()) action(); });
  }
  let controller: ReturnType<typeof createEntryController>;
  let lastProfile: string | undefined;
  function render(state: Readonly<EntryState>) {
    root.replaceChildren();
    root.append(element("h1", "Account and community entry"));
    const status = element("p", state.message); status.setAttribute("role", "status"); status.setAttribute("aria-live", "polite"); root.append(status);
    root.append(element("p", PARTICIPATION_NOTICE));
    if (state.phase === "member" && state.profile) {
      root.append(element("p", state.profile.givenName ? `Signed in as ${state.profile.givenName}.` : "Your profile needs setup."));
      root.append(element("p", "Community access does not confirm ride eligibility, message consent, a ride request or a driver offer."));
      for (const [text, href] of [["Household and traveler facts", options.householdHref ?? "/household"], ["Rider setup", options.riderHref ?? "/requester"], ["Driver setup", options.driverHref ?? "/driver"]]) {
        const link = element("a", text); link.href = href ?? "/"; root.append(link, element("br"));
      }
      root.append(button("Recheck access", () => { void controller.refresh(); }, state.busy));
      if (lastProfile !== state.profile.personId) { lastProfile = state.profile.personId; options.onMember?.(state.profile); }
    } else {
      lastProfile = undefined;
      if (state.phase === "code") {
        const form = element("form"); const code = field(form, "Phone code", "code"); code.inputMode = "numeric";
        formSubmit(form, "Verify phone code", state.busy, () => { const value = code.value; code.value = ""; void controller.verify(value); }); root.append(form);
      } else if (!state.authenticated) {
        root.append(button("Sign up", () => controller.select("signup"), state.busy), button("Sign in to an existing account", () => controller.select("signin"), state.busy));
        const form = element("form"); form.append(element("h2", state.flow === "signup" ? "Sign up" : "Sign in to an existing account"));
        const phone = field(form, "Phone number", "phone", "tel");
        formSubmit(form, "Request phone code", state.busy, () => { const value = phone.value; phone.value = ""; void controller.start({ flow: state.flow, phone: value }); }); root.append(form);
        root.append(element("p", "Phone-code delivery uses the external activation seam. If unavailable, community approval is still a separate step."));
      }
      if (["waiting", "declined", "accepted", "approved"].includes(state.phase)) {
        root.append(element("p", state.phase === "approved" ? "Approval is recorded. Sign in with the number in your request before accepting membership." : "Joining requires a super-leader's approval. You may check the request again here."));
        root.append(button("Check approval", () => { void controller.checkApproval(); }, state.busy));
        if (state.phase === "accepted") root.append(button("Check community access", () => { void controller.refresh(); }, state.busy));
        if (state.phase === "approved" && state.authenticated) {
          const form = element("form"); form.append(element("h2", "Choose how to participate"));
          const rider = field(form, "Rider", "rider", "checkbox"); rider.required = false;
          const driver = field(form, "Driver", "driver", "checkbox"); driver.required = false;
          formSubmit(form, "Accept community membership", state.busy, () => { void controller.accept({ rider: rider.checked, driver: driver.checked }); }); root.append(form);
        }
      } else if (state.flow === "signup" && state.phase !== "code") {
        const form = element("form"); form.append(element("h2", "Request community approval"));
        const code = field(form, "Community join code", "joinCode"); const name = field(form, "Given name", "givenName");
        const birthDate = field(form, "Birth date", "birthDate", "date"); const phone = field(form, "Phone number for this request", "phone", "tel");
        formSubmit(form, "Request approval", state.busy, () => {
          const input = { code: code.value, givenName: name.value, birthDate: birthDate.value, phone: phone.value };
          for (const field of [code, name, birthDate, phone]) field.value = "";
          void controller.submitJoin(input);
        }); root.append(form);
      }
    }
    root.append(button("Clear this view", () => controller.clear(), false));
  }
  controller = createEntryController(options.client ?? createAccountClient({ wardId: options.wardId }), render);
  const view = doc.defaultView;
  const clear = () => controller.clear();
  view?.addEventListener("pagehide", clear);
  // A restored page never resurrects previously authorized private content.
  const restore = (event: PageTransitionEvent) => { if (event.persisted) controller.clear(); };
  view?.addEventListener("pageshow", restore);
  return {
    refresh: () => controller.refresh(), clear,
    dispose() { controller.dispose(); view?.removeEventListener("pagehide", clear); view?.removeEventListener("pageshow", restore); root.replaceChildren(); },
  };
}
