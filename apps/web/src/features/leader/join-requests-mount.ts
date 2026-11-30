/** Leader screen for joining: set the community join code, see who is waiting, approve or decline.
 * The server decides who is a leader on every request; this screen holds no authority and shows a
 * non-leader only that the list is not available. Approval grants no membership by itself: the
 * applicant still accepts with the phone number they gave. */
export interface JoinRequestsOptions {
  wardId: string;
  /** Scoped same-origin fetch from the shell (abort, session generation, epoch). */
  fetcher: typeof fetch;
  csrf(signal: AbortSignal): Promise<string | null>;
  signal: AbortSignal;
}
type Waiting = { requestId: string; givenName: string; createdAt: string };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function mountJoinRequests(root: HTMLElement, options: JoinRequestsOptions) {
  const doc = root.ownerDocument;
  let live = true, pending = 0;
  const element = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string) => {
    const node = doc.createElement(tag); if (text !== undefined) node.textContent = text; return node;
  };
  const section = element("section"); section.setAttribute("aria-label", "Join requests");
  const status = element("p"); status.setAttribute("role", "status"); status.setAttribute("aria-live", "polite");
  const codeForm = element("form"), list = element("div");
  const codeLabel = element("label", "New community join code"), codeInput = element("input");
  codeInput.name = "joinCode"; codeInput.required = true; codeInput.minLength = 6; codeInput.autocomplete = "off";
  codeLabel.append(codeInput);
  const codeSubmit = element("button", "Set join code"); codeSubmit.type = "submit";
  codeForm.append(element("h3", "Community join code"),
    element("p", "Give this code to people you invite. A code only lets someone ask to join; you approve each request here."),
    codeLabel, codeSubmit);
  const refresh = element("button", "Check join requests"); refresh.type = "button";
  section.append(element("h2", "Join requests"), status, codeForm, element("h3", "Waiting for approval"), list, refresh);
  root.append(section);
  const say = (message: string) => { if (live) status.textContent = message; };
  const current = () => live && !options.signal.aborted;

  async function send(method: "GET" | "PUT" | "POST", path: string, body?: unknown): Promise<{ status: number; body: unknown } | null> {
    const headers: Record<string, string> = { accept: "application/json", "x-seats-ward": options.wardId };
    if (method !== "GET") {
      const token = await options.csrf(options.signal);
      if (!current() || !token) return null;
      headers["x-seats-csrf"] = token; headers["content-type"] = "application/json";
    }
    // Only a change in flight holds the screen and other changes; a list read never blocks typing a code.
    if (method !== "GET") pending++;
    try {
      const response = await options.fetcher(path, { method, headers, credentials: "same-origin", cache: "no-store", redirect: "error",
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      let parsed: unknown = null;
      try { parsed = await response.json(); } catch { parsed = null; }
      return current() ? { status: response.status, body: parsed } : null;
    } catch { return null; }
    finally { if (method !== "GET") pending--; }
  }

  const policies = element("section");
  section.append(policies);
  async function loadPolicies() {
    const result = await send("GET", "/v1/ride-policies");
    if (!current() || result?.status !== 200) return;
    const entries = (result.body as {value?: unknown})?.value;
    if (!Array.isArray(entries)) return;
    policies.replaceChildren();
    for (const policy of entries) {
      if (!policy || typeof policy.label !== "string" || typeof policy.rules !== "string"
        || typeof policy.digest !== "string" || typeof policy.accepted !== "boolean") continue;
      policies.append(element("h3", policy.label), element("p", policy.rules));
      if (policy.accepted) {
        policies.append(element("p", policy.label + " accepted."));
        continue;
      }
      const accept = element("button", "Accept " + policy.label.toLowerCase());
      accept.type = "button";
      accept.addEventListener("click", async () => {
        accept.disabled = true;
        const saved = await send("POST", "/v1/ride-policies", { digest: policy.digest });
        if (!current()) return;
        if (saved?.status === 200) await loadPolicies();
        else { accept.disabled = false; say("The policy could not be accepted. Reload the current rules."); }
      });
      policies.append(accept);
    }
  }

  function render(rows: readonly Waiting[]) {
    list.replaceChildren();
    if (rows.length === 0) { list.append(element("p", "Nobody is waiting for approval.")); return; }
    const items = element("ul");
    for (const row of rows) {
      const item = element("li"), asked = new Date(row.createdAt);
      item.append(element("span", `${row.givenName} asked to join${Number.isFinite(asked.getTime()) ? ` on ${asked.toLocaleDateString()}` : ""}. `));
      for (const approve of [true, false]) {
        const action = element("button", `${approve ? "Approve" : "Decline"} ${row.givenName}`); action.type = "button";
        action.addEventListener("click", () => { void decide(row, approve); });
        item.append(action);
      }
      items.append(item);
    }
    list.append(items);
  }

  async function load(after?: string) {
    if (!current()) return;
    if (!after) say("Checking join requests…");
    const result = await send("GET", "/v1/join-requests");
    if (!current()) return;
    if (!result) { say("Join requests could not be checked. Try again."); return; }
    if (result.status === 403) { list.replaceChildren(); codeForm.hidden = true; say("Only a community leader can review join requests."); return; }
    const value = result.status === 200 && result.body && typeof result.body === "object" ? (result.body as { value?: unknown }).value : null;
    if (!Array.isArray(value) || !value.every(row => row && typeof row === "object" && UUID.test(String((row as Waiting).requestId))
      && typeof (row as Waiting).givenName === "string" && typeof (row as Waiting).createdAt === "string")) {
      say("Join requests could not be checked. Try again."); return;
    }
    render(value as Waiting[]);
    say(after ?? (value.length === 0 ? "No join requests are waiting." : `${value.length} join ${value.length === 1 ? "request is" : "requests are"} waiting.`));
  }

  async function decide(row: Waiting, approve: boolean) {
    if (!current()) return;
    if (pending > 0) { say("Wait for the previous change to finish, then try again."); return; }
    for (const control of list.querySelectorAll("button")) control.disabled = true;
    const result = await send("POST", `/v1/join-requests/${encodeURIComponent(row.requestId)}/decision`, { approve });
    if (!current()) return;
    if (result?.status === 200) { await load(approve ? `Approved ${row.givenName}. They finish joining by signing in with the number they gave.` : `Declined ${row.givenName}.`); return; }
    await load(result?.status === 404 ? `${row.givenName}'s request was already decided.` : "That decision could not be saved. Check the list and try again.");
  }

  codeForm.addEventListener("submit", event => {
    event.preventDefault();
    if (!current() || !codeForm.reportValidity()) return;
    if (pending > 0) { say("Wait for the previous change to finish, then try again."); return; }
    const code = codeInput.value; codeInput.value = "";
    void send("PUT", "/v1/join-code", { code }).then(result => {
      if (!current()) return;
      say(result?.status === 200 ? "Join code set. The previous code no longer works."
        : result?.status === 422 ? "Use at least six characters for the join code."
        : result?.status === 403 ? "Only a community leader can set the join code."
        : "The join code could not be saved. Try again.");
    });
  });
  refresh.addEventListener("click", () => { void load(); });
  void load();
  void loadPolicies();
  return {
    hasUncertainIntent: () => pending > 0,
    clear() { live = false; root.replaceChildren(); },
    dispose() { live = false; root.replaceChildren(); },
  };
}
