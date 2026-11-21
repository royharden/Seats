import { saveDriverStatus } from "./driver-status-source.ts";
import { createElement as h, useRef, useState, type FormEvent } from "react";
import type { OfferTransportOptions } from "./offer-source.ts";
import type { createFirstVehicleSource } from "./first-vehicle-source.ts";

export function FirstVehicle(props: { needsLanguage: boolean; needsHousehold: boolean; occurrenceId: string; expectedVersion: number;
  source: ReturnType<typeof createFirstVehicleSource>; onSaved(): void }) {
  const [busy, setBusy] = useState(false), [message, setMessage] = useState("");
  const pending = useRef(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current) return;
    const data = new FormData(event.currentTarget);
    pending.current = true;
    setBusy(true);
    try {
      const result = await props.source.submit(props.occurrenceId, props.expectedVersion, data);
      if (result === "saved") props.onSaved();
      else setMessage(result === "uncertain" ? "Save could not be confirmed. Retry the same declaration." :
        "Vehicle could not be saved. Check your details and reopen your driver page.");
    } finally { pending.current = false; setBusy(false); }
  }
  return h("form", { onSubmit: submit },
    h("fieldset", { disabled: busy || props.source.hasIntent() }, h("legend", null, "Declare your first vehicle"),
      props.needsLanguage ? h("label", null, "Preferred message language", h("select", { name:"messageLanguage", defaultValue:"", required:true },
        h("option", { value:"", disabled:true }, "Choose a language"), h("option", { value:"en", lang:"en" }, "English"),
        h("option", { value:"es", lang:"es" }, "Español"), h("option", { value:"pt-BR", lang:"pt-BR" }, "Português (Brasil)"))) : null,
      props.needsHousehold ? h("label", null, h("input", { name:"createHousehold", type:"checkbox", value:"yes", required:true }),
        "Create my household in this community with me as its first member if I do not already have one.") : null,
      h("label", null, "Vehicle name", h("input", { name: "label", required: true, maxLength: 100 })),
      h("label", null, "Usable seats including the driver", h("input", { name: "seats", type: "number", min: 2, max: 15, required: true })),
      h("label", null, "Usable child-restraint positions", h("input", { name: "positions", type: "number", min: 0, max: 14, required: true })),
      h("label", null, "Volunteer preference", h("select", { name: "tier", defaultValue: "", required: true },
        h("option", { value: "", disabled: true }, "Choose your preference"),
        h("option", { value: "every_week" }, "Every week"), h("option", { value: "every_week_with_breaks" }, "Every week with breaks"),
        h("option", { value: "ask_others_first" }, "Ask others first"), h("option", { value: "emergencies_only" }, "Emergencies only"))),
      h("label", null, h("input", { name: "license", type: "checkbox", value: "yes", required: true }), "I have a current driver's license."),
      h("label", null, h("input", { name: "volunteering", type: "checkbox", value: "yes", required: true }), "I volunteer to drive.")),
    h("button", { disabled: busy, type: "submit" }, props.source.hasIntent() ? "Retry same declaration" : "Save vehicle"),
    h("p", { role: "status" }, message));
}

export function DriverStatus(props: { revision: number; transport: OfferTransportOptions; onReload(): void }) {
  const [message, setMessage] = useState(""), [busy, setBusy] = useState(false);
  const pending = useRef(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const answer = new FormData(event.currentTarget).get("missionary");
    if (pending.current || (answer !== "yes" && answer !== "no")) return;
    pending.current = true;
    setBusy(true);
    try {
      const result = await saveDriverStatus(props.transport, props.revision, answer);
      if (result === "reload") props.onReload();
      else if (result === "unavailable") setMessage("Reopen your driver page to check whether your status was saved.");
    } finally { pending.current = false; setBusy(false); }
  }
  return h("form", { onSubmit: submit }, h("fieldset", { disabled: busy }, h("legend", null, "Are you currently a full-time missionary?"),
    ["yes","no"].map(answer => h("label", { key: answer }, h("input", { type: "radio", name: "missionary", required: true, value: answer }),
      answer === "yes" ? "Yes" : "No")), h("button", { type:"submit" }, "Save driver status")), h("p", {role:"status"}, message));
}
