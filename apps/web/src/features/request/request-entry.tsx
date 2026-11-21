import { createElement as h, useEffect, useRef, useState, type ReactElement } from "react";
import type { RequestEntryInput, RequestEntrySource } from "./request-entry-source.ts";
export interface RequestEntryProps {
  occurrence: { id: string; label: string; localDate: string; startLocal: string; timezone: string; destination: string };
  riderId: string; source: RequestEntrySource; onCommitted(id: string): void;
}
/** First-rider self entry. Server authorizes every subject; household expansion
 * remains separate. Host remounts at session/occurrence changes and aborts source. */
export function RequestEntry({ occurrence, riderId, source, onCommitted }: RequestEntryProps): ReactElement {
  const [address, setAddress] = useState(""), [outbound, setOutbound] = useState(true), [returnNeeded, setReturn] = useState(true);
  const [busy, setBusy] = useState(false), [saved, setSaved] = useState(false), [uncertain, setUncertain] = useState(false), [message, setMessage] = useState("");
  const live = useRef(true), pending = useRef(false), completed = useRef(false), pinned = useRef<RequestEntryInput | null>(null);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const locked = busy || saved || uncertain || source.hasUncertainIntent();
  const submit = async () => {
    if (pending.current || completed.current) return;
    pending.current = true; setBusy(true);
    pinned.current ??= { occurrenceId: occurrence.id, riderIds: [riderId], outbound: outbound ? "required" : "declined",
      return: returnNeeded ? "required" : "declined", pickup: { source: "entered", addressLine: address } };
    try {
      const result = await source.submit(pinned.current);
      if (!live.current) return;
      if (result.kind === "committed") {
        completed.current = true; setSaved(true); pinned.current = null; setUncertain(false);
        setMessage("Ride request saved. Outbound and return are arranged separately.");
        try { onCommitted(result.requestId); } catch { setMessage("Ride request saved. Reopen your ride to check its current status."); }
      }
      else if (result.kind === "uncertain") { setUncertain(true); setMessage("We could not confirm the result. Retry the same request."); }
      else if (result.kind === "refused") {
        if (!source.hasUncertainIntent()) { pinned.current = null; setUncertain(false); }
        setMessage(result.family === "cutoff_closed" ? "Requests are closed for this occurrence. Contact your leaders."
          : result.family === "forbidden" ? "This request is not available. Recheck community access."
          : "Your request could not be saved. Check your entry or sign in again.");
      }
    } catch { if (live.current) { setUncertain(true); setMessage("We could not confirm the result. Retry the same request."); } }
    finally { pending.current = false; if (live.current) setBusy(false); }
  };
  return h("section", { "aria-label": "Request a ride" }, h("h2", null, "Request a ride"),
    h("p", null, `${occurrence.label}: ${occurrence.localDate}, ${occurrence.startLocal} ${occurrence.timezone}`), h("p", null, `Destination: ${occurrence.destination}`),
    h("form", { onSubmit: (e: { preventDefault(): void }) => { e.preventDefault(); void submit(); } },
      h("fieldset", { disabled: locked }, h("legend", null, "Your requested legs"),
        h("label", null, "Pickup address", h("input", { value: address, required: true, onChange: (e: { target: { value: string } }) => setAddress(e.target.value), autoComplete: "street-address" })),
        h("label", null, h("input", { type: "checkbox", checked: outbound, onChange: (e: { target: { checked: boolean } }) => setOutbound(e.target.checked) }), "Outbound ride needed"),
        h("label", null, h("input", { type: "checkbox", checked: returnNeeded, onChange: (e: { target: { checked: boolean } }) => setReturn(e.target.checked) }), "Return ride needed")),
      h("p", null, "Outbound and return are arranged separately."),
      h("button", { type: "submit", disabled: busy || saved || !address.trim() || (!outbound && !returnNeeded) }, busy ? "Saving…" : saved ? "Request saved" : locked ? "Retry same request" : "Save request")),
    h("p", { role: "status", "aria-live": "polite" }, message));
}
