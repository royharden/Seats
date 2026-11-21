import { createElement as h, useEffect, useRef, useState, type ReactElement } from "react";
import type { CommitmentWindow, OfferInput, OfferSource } from "./offer-source.ts";
import { bindRideAlongSnapshot, chooseRideAlong, declaredRideAlongs, newRideAlongDraft, pinOfferAttempt, resetRideAlongConfirmation, rideAlongSnapshotKey, type OfferLeg } from "./ride-along-draft.ts";

export interface DriverOfferProps {
  occurrence: { id: string; label: string; localDate: string; startLocal: string; timezone: string; destination: string };
  /** Server-filtered current own vehicles; capacity is a display fact, never a posted grant. */
  vehicles: readonly { id: string; label: string; outboundRiderSeats: number | null; returnRiderSeats: number | null }[];
  /** Current server-scoped own household picker, excluding the driver. Null is
   * unavailable; an explicit authorized [] is different and still needs affirmation. */
  rideAlongPeople: readonly { personId: string; displayName: string }[] | null;
  /** Current GET fact tuple (input/tenant/vehicle revision and full picker facts).
   * Lifecycle binding only; the API still validates every fact at save. */
  occupancySnapshot: string;
  readiness: { kind: "ready" } | { kind: "held"; message: string } | { kind: "denied" };
  expectedVersion: number;
  source: OfferSource;
  onSaved(offerId: string): void;
}
function zonedParts(instant: Date, timeZone: string): { year: number; month: number; day: number; hour: number; minute: number } | null {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }).formatToParts(instant);
  const value = Object.fromEntries(parts.map(part => [part.type, part.value]));
  const year = Number(value.year), month = Number(value.month), day = Number(value.day), hour = Number(value.hour), minute = Number(value.minute);
  if (![year, month, day, hour, minute].every(Number.isInteger)) return null;
  return { year, month, day, hour, minute };
}
function zonedInstant(localDate: string, time: string, timeZone: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(localDate) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return null;
  const [year, month, day] = localDate.split("-").map(Number);
  const [hour, minute] = time.split(":").map(Number);
  let utc = Date.UTC(year!, month! - 1, day, hour, minute);
  try {
    for (let pass = 0; pass < 2; pass += 1) {
      const seen = zonedParts(new Date(utc), timeZone);
      if (!seen) return null;
      utc += Date.UTC(year!, month! - 1, day, hour, minute) - Date.UTC(seen.year, seen.month - 1, seen.day, seen.hour, seen.minute);
    }
    const checked = zonedParts(new Date(utc), timeZone);
    if (!checked || checked.year !== year || checked.month !== month || checked.day !== day || checked.hour !== hour || checked.minute !== minute) return null;
    return new Date(utc).toISOString();
  } catch {
    return null;
  }
}
/** Both entered ends become the checked interval. An empty end is not filled in. */
export function offerCommitmentWindow(
  occurrence: { localDate: string; timezone: string },
  start: string,
  end: string,
): CommitmentWindow | undefined {
  if (!start.trim() || !end.trim()) return undefined;
  const from = zonedInstant(occurrence.localDate, start.trim(), occurrence.timezone);
  const to = zonedInstant(occurrence.localDate, end.trim(), occurrence.timezone);
  if (!from || !to) return undefined;
  return { from, to };
}
export function offerSubmitInput(fields: {
  occurrenceId: string; vehicleId: string; outbound: boolean; return: boolean;
  startPoint: string; earliestLeave: string; showPhoneOnDay: boolean;
  rideAlongs: OfferInput["rideAlongs"];
  occurrence: { localDate: string; timezone: string };
  windowStart: string; windowEnd: string;
}): OfferInput {
  const commitmentWindow = offerCommitmentWindow(fields.occurrence, fields.windowStart, fields.windowEnd);
  return {
    occurrenceId: fields.occurrenceId, vehicleId: fields.vehicleId, outbound: fields.outbound, return: fields.return,
    startPoint: fields.startPoint, earliestLeave: fields.earliestLeave, showPhoneOnDay: fields.showPhoneOnDay,
    rideAlongs: fields.rideAlongs, ...(commitmentWindow ? { commitmentWindow } : {}),
  };
}
const refusedWords = (family: string) => family === "forbidden" ? "This offer is not available. Sign in again or recheck community access."
  : family === "version_conflict" ? "Your offer changed. Reload it before saving."
  : family === "capacity_unavailable" ? "The car is no longer available. Recheck your offer."
  : family === "resolve_previous_offer" ? "Resolve the previous offer before changing it."
  : family === "missing_fact" ? "Confirm the ride-alongs for each offered leg and recheck current traveler facts."
  : "The offer could not be saved. Check your details or contact your coordinator.";

export function DriverOffer(props: DriverOfferProps): ReactElement {
  const [vehicleId, setVehicle] = useState(props.vehicles[0]?.id ?? "");
  const [outbound, setOutbound] = useState<boolean | null>(null), [returnLeg, setReturn] = useState<boolean | null>(null);
  const [startPoint, setStart] = useState(""), [earliestLeave, setLeave] = useState("");
  const [windowStart, setWindowStart] = useState(""), [windowEnd, setWindowEnd] = useState("");
  const [rideAlongDraft, setRideAlongDraft] = useState(newRideAlongDraft);
  const [phone, setPhone] = useState(false), [busy, setBusy] = useState(false), [saved, setSaved] = useState(false), [uncertain, setUncertain] = useState(false), [message, setMessage] = useState("");
  const live = useRef(true), pending = useRef(false), completed = useRef(false), pinned = useRef<ReturnType<typeof pinOfferAttempt> | null>(null);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const vehicle = props.vehicles.find(v => v.id === vehicleId);
  const [eventRevised, setEventRevised] = useState(false);
  const locked = eventRevised || busy || saved || uncertain || props.source.hasUncertainIntent();
  const legs: OfferLeg[] = [...(outbound ? ["outbound" as const] : []), ...(returnLeg ? ["return" as const] : [])];
  const permittedIds = props.rideAlongPeople?.map(p => p.personId) ?? null;
  const pickerSnapshot = rideAlongSnapshotKey(props.expectedVersion, props.rideAlongPeople, props.occupancySnapshot);
  const currentDraft = bindRideAlongSnapshot(rideAlongDraft, pickerSnapshot);
  // Derived binding holds immediately in this render; persist the reset so a
  // later restored picker cannot bring back a previous empty affirmation.
  useEffect(() => { setRideAlongDraft(current => bindRideAlongSnapshot(current, pickerSnapshot)); }, [pickerSnapshot]);
  const declarations = declaredRideAlongs(currentDraft, legs, permittedIds);
  function legChoice(leg: OfferLeg, choice: boolean | null, choose: (value: boolean) => void) {
    return h("fieldset", null, h("legend", null, `Offer ${leg}`),
      [true, false].map(value => h("label", { key: String(value) },
        h("input", { type: "radio", name: leg, required: true, checked: choice === value,
          onChange: () => { choose(value); setRideAlongDraft(resetRideAlongConfirmation); } }), value ? "Yes" : "No")));
  }
  function rideAlongFields(leg: OfferLeg) {
    return h("fieldset", { key: leg, disabled: !legs.includes(leg) || locked || props.readiness.kind !== "ready" || props.rideAlongPeople === null },
      h("legend", null, leg === "outbound" ? "Outbound ride-alongs" : "Return ride-alongs"),
      props.rideAlongPeople === null ? h("p", { role: "status" }, "Current household ride-alongs are unavailable. Recheck access before saving.")
        : props.rideAlongPeople.length === 0 ? h("p", null, "No other household people are available to select. Confirm below if nobody is riding along.")
          : props.rideAlongPeople.map(person => h("label", { key: person.personId }, h("input", { type: "checkbox",
            checked: currentDraft[leg].personIds.includes(person.personId), onChange: (e: { target: { checked: boolean } }) => {
              const checked = e.target.checked;
              setRideAlongDraft(current => chooseRideAlong(bindRideAlongSnapshot(current, pickerSnapshot), leg, person.personId, checked, permittedIds ?? []));
            } }), person.displayName)),
      h("label", null, h("input", { type: "checkbox", checked: currentDraft[leg].confirmed,
        onChange: (e: { target: { checked: boolean } }) => {
          const checked = e.target.checked;
          setRideAlongDraft(current => { const bound = bindRideAlongSnapshot(current, pickerSnapshot);
            return { ...bound, [leg]: { personIds: [...bound[leg].personIds], confirmed: checked } }; });
        } }),
        `I confirm this is the complete ${leg} ride-along list, including nobody if empty.`));
  }
  async function submit() {
    if (outbound === null || returnLeg === null || pending.current || completed.current || props.readiness.kind !== "ready" || (!pinned.current && declarations === null)) return;
    pending.current = true; setBusy(true);
    pinned.current ??= pinOfferAttempt(offerSubmitInput({
      occurrenceId: props.occurrence.id, vehicleId, outbound, return: returnLeg, startPoint, earliestLeave,
      showPhoneOnDay: phone, rideAlongs: declarations!, occurrence: props.occurrence, windowStart, windowEnd,
    }), props.expectedVersion);
    const attempt = pinned.current;
    try {
      const result = await props.source.submit(attempt.input, attempt.expectedVersion);
      if (!live.current) return;
      if (result.kind === "saved") {
        completed.current = true; setSaved(true); pinned.current = null; setUncertain(false);
        setMessage(`Offer saved for ${props.occurrence.label}. Assignments are separate.`);
        try { props.onSaved(result.offerId); } catch { setMessage("Offer saved. Reopen your offer to check its current status."); }
      }
      else if (result.kind === "refused" && result.family === "event_revised") {
        completed.current = true;
        pinned.current = null;
        setUncertain(false);
        setEventRevised(true);
        setMessage("The event changed after your earlier offer. Reopen the event to review its current details and your offer.");
      }
      else if (result.kind === "uncertain") { setUncertain(true); setMessage("We could not confirm whether the offer saved. Retry this same offer."); }
      else if (result.kind === "refused") { setMessage(refusedWords(result.family)); if (!props.source.hasUncertainIntent()) { pinned.current = null; setUncertain(false); } }
    } catch { if (live.current) { setUncertain(true); setMessage("We could not confirm whether the offer saved. Retry this same offer."); } }
    finally { pending.current = false; if (live.current) setBusy(false); }
  }
  return h("section", { "aria-label": "Offer a ride" }, h("h2", null, "Offer a ride"),
    props.readiness.kind === "denied" ? h("p", { role: "status" }, "This offer is not available. Recheck community access.")
      : h("div", null,
        h("p", null, `${props.occurrence.label}: ${props.occurrence.localDate}, ${props.occurrence.startLocal} ${props.occurrence.timezone}`),
        h("p", null, `Destination: ${props.occurrence.destination}`),
        props.readiness.kind === "held" ? h("p", { role: "status" }, props.readiness.message) : null,
        h("form", { onSubmit: (e: { preventDefault(): void }) => { e.preventDefault(); void submit(); } },
          h("fieldset", { disabled: locked || props.readiness.kind !== "ready" }, h("legend", null, `Offer for ${props.occurrence.label}`),
            h("label", null, "Vehicle", h("select", { value: vehicleId, required: true, onChange: (e: { target: { value: string } }) => { setVehicle(e.target.value); setRideAlongDraft(resetRideAlongConfirmation); } },
              h("option", { value: "", disabled: true }, "Choose your vehicle"), ...props.vehicles.map(v => h("option", { key: v.id, value: v.id }, v.label)))),
            legChoice("outbound", outbound, setOutbound),
            legChoice("return", returnLeg, setReturn),
            h("p", null, `Last saved offer — Outbound rider seats: ${vehicle?.outboundRiderSeats ?? "not declared"}; return rider seats: ${vehicle?.returnRiderSeats ?? "not declared"}.`),
            h("p", null, "Available seats and child-restraint positions are checked again from your current vehicle and ride-alongs when saving."),
            h("label", null, "Start point", h("input", { value: startPoint, required: true, onChange: (e: { target: { value: string } }) => setStart(e.target.value) })),
            h("label", null, "Earliest leave (local time)", h("input", { type: "time", value: earliestLeave, required: true, onChange: (e: { target: { value: string } }) => setLeave(e.target.value) })),
            h("label", null, "Commitment start (local time)", h("input", { type: "time", value: windowStart, onChange: (e: { target: { value: string } }) => setWindowStart(e.target.value) })),
            h("label", null, "Commitment end (local time)", h("input", { type: "time", value: windowEnd, onChange: (e: { target: { value: string } }) => setWindowEnd(e.target.value) })),
            h("label", null, h("input", { type: "checkbox", checked: phone, onChange: (e: { target: { checked: boolean } }) => setPhone(e.target.checked) }), "Show my phone to assigned riders on the day")),
          rideAlongFields("outbound"), rideAlongFields("return"),
          h("p", null, `This offer is for ${props.occurrence.label} only. Saving an offer does not mean a rider has been assigned.`),
          h("button", { type: "submit", disabled: eventRevised || busy || saved || props.readiness.kind !== "ready" || !vehicleId || outbound === null || returnLeg === null || (!outbound && !returnLeg) || !startPoint.trim() || !earliestLeave || (!pinned.current && declarations === null) },
            eventRevised ? "Event changed" : busy ? "Saving…" : saved ? "Offer saved" : locked ? "Retry same offer" : "Save offer"))),
    h("p", { role: "status", "aria-live": "polite" }, message));
}
