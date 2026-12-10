/** Leader panel: which stops of this occurrence have a member-confirmed place. Read-only. It shows
 * no address and no map position, and it offers no way to check or confirm a member's address:
 * only the member can do that, in their own request or offer. The server decides who may read it. */
export interface PlaceStatusOptions {
  wardId: string; occurrenceId: string;
  /** Scoped same-origin fetch from the shell (abort, session generation, epoch). */
  fetcher: typeof fetch; signal: AbortSignal;
}
export interface PlaceStop {
  ownerKind: "pickup" | "driver_start" | "venue"; status: "not_checked" | "needs_checking" | "candidates" | "confirmed";
  label: string | null; providerEligible: boolean; attribution: string | null;
}
const KIND = ["pickup", "driver_start", "venue"] as const, STATUS = ["not_checked", "needs_checking", "candidates", "confirmed"] as const;
const optionalText = (v: unknown): v is string | null => v === null || (typeof v === "string" && v.trim() !== "");

export function readPlaceStops(body: unknown): PlaceStop[] | null {
  const value = body && typeof body === "object" ? (body as { value?: unknown }).value : null;
  const stops = value && typeof value === "object" ? (value as { stops?: unknown }).stops : null;
  if (!Array.isArray(stops)) return null;
  const read: PlaceStop[] = [];
  for (const raw of stops as Record<string, unknown>[]) {
    if (!raw || typeof raw !== "object" || !KIND.includes(raw.owner_kind as never) || !STATUS.includes(raw.status as never)
      || !optionalText(raw.label) || typeof raw.provider_eligible !== "boolean" || !optionalText(raw.attribution)) return null;
    read.push({ ownerKind: raw.owner_kind as PlaceStop["ownerKind"], status: raw.status as PlaceStop["status"],
      label: raw.label, providerEligible: raw.provider_eligible, attribution: raw.attribution });
  }
  return read;
}
/** One line per stop, numbered within its kind; no names, addresses or positions. */
export function placeStopLines(stops: readonly PlaceStop[]): string[] {
  const counts = { pickup: 0, driver_start: 0, venue: 0 };
  return stops.map(stop => {
    const name = stop.ownerKind === "venue" ? "Destination" : `${stop.ownerKind === "pickup" ? "Pickup" : "Driver start"} ${++counts[stop.ownerKind]}`;
    const words = stop.status === "confirmed" ? (stop.providerEligible ? "confirmed by the member" : "confirmed, but too broad to route")
      : stop.status === "candidates" ? "checked; waiting for the member to pick a match"
      : stop.status === "needs_checking" ? "no clear match" : "not checked by the member";
    return `${name}: ${words}${stop.label ? ` (${stop.label})` : ""}.`;
  });
}

export function mountPlaceStatus(root: HTMLElement, options: PlaceStatusOptions) {
  const doc = root.ownerDocument; let live = true;
  const element = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string) => {
    const node = doc.createElement(tag); if (text !== undefined) node.textContent = text; return node;
  };
  const section = element("section"); section.setAttribute("aria-label", "Confirmed places"); section.hidden = true;
  const status = element("p"); status.setAttribute("role", "status");
  const list = element("ul"), credit = element("p"), reload = element("button", "Reload confirmed places"); reload.type = "button";
  section.append(element("h2", "Confirmed places"),
    element("p", "Real drive times are used only when every stop in the plan has a place its own member confirmed. Otherwise the plan uses estimates."),
    status, list, credit, reload);
  root.append(section);
  const current = () => live && !options.signal.aborted;
  async function load() {
    let response: Response, body: unknown = null;
    try {
      response = await options.fetcher(`/v1/places/status?occurrence_id=${encodeURIComponent(options.occurrenceId)}`,
        { method: "GET", headers: { accept: "application/json", "x-seats-ward": options.wardId } });
      try { body = await response.json(); } catch { body = null; }
    } catch { if (current()) { section.hidden = false; status.textContent = "Confirmed places could not be loaded."; } return; }
    if (!current()) return;
    // Not this leader's to see (or the feature is absent): say nothing rather than hint at it.
    if (response.status === 403 || response.status === 404) { section.hidden = true; return; }
    const stops = response.status === 200 ? readPlaceStops(body) : null;
    section.hidden = false; list.replaceChildren(); credit.textContent = "";
    if (!stops) { status.textContent = "Confirmed places could not be loaded."; return; }
    status.textContent = stops.length ? "" : "No stops to show yet.";
    for (const line of placeStopLines(stops)) list.append(element("li", line));
    credit.textContent = [...new Set(stops.map(stop => stop.attribution).filter((line): line is string => !!line))].join(" ");
  }
  reload.addEventListener("click", () => { void load(); });
  void load();
  return { clear() { live = false; section.remove(); }, dispose() { live = false; section.remove(); } };
}
