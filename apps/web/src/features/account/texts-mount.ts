/** The member's own text-message choice: see what is recorded, agree to texts, or stop them.
 * The server decides whose record this is from the session; nothing here names a person or a
 * number to change. Stopping texts changes no ride, request or assignment. */
export interface TextsOptions {
  wardId: string;
  /** Scoped same-origin fetch from the shell (abort, session generation, epoch). */
  fetcher: typeof fetch;
  csrf(signal: AbortSignal): Promise<string | null>;
  signal: AbortSignal;
}
type ConsentRow = { phone: string; state: "given" | "stopped" | "disputed"; route: string };

export function mountTextChoice(root: HTMLElement, options: TextsOptions) {
  const doc = root.ownerDocument;
  let live = true, pending = 0;
  const element = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string) => {
    const node = doc.createElement(tag); if (text !== undefined) node.textContent = text; return node;
  };
  const section = element("section"); section.setAttribute("aria-label", "Text messages");
  const status = element("p"); status.setAttribute("role", "status"); status.setAttribute("aria-live", "polite");
  const record = element("div"), actions = element("div");
  section.append(element("h2", "Text messages"), status, record, actions,
    element("p", "Stopping texts does not cancel a ride or change a plan. You can still use Seats here."));
  root.append(section);
  const say = (message: string) => { if (live) status.textContent = message; };
  const current = () => live && !options.signal.aborted;

  async function send(method: "GET" | "POST", path: string): Promise<{ status: number; body: unknown } | null> {
    const headers: Record<string, string> = { accept: "application/json", "x-seats-ward": options.wardId };
    if (method === "POST") {
      const token = await options.csrf(options.signal);
      if (!current() || !token) return null;
      headers["x-seats-csrf"] = token; headers["content-type"] = "application/json";
      pending++;
    }
    try {
      const response = await options.fetcher(path, { method, headers, credentials: "same-origin", cache: "no-store", redirect: "error",
        ...(method === "POST" ? { body: "{}" } : {}) });
      let parsed: unknown = null;
      try { parsed = await response.json(); } catch { parsed = null; }
      return current() ? { status: response.status, body: parsed } : null;
    } catch { return null; }
    finally { if (method === "POST") pending--; }
  }

  function render(rows: readonly ConsentRow[]) {
    record.replaceChildren(); actions.replaceChildren();
    const on = rows.some(row => row.state === "given"), stopped = rows.some(row => row.state === "stopped");
    record.append(element("p", on ? "Texts from Seats are on for your number."
      : stopped ? "Texts from Seats are stopped for your number."
      : "You have not agreed to texts from Seats."));
    const button = (label: string, action: () => void) => {
      const node = element("button", label); node.type = "button"; node.addEventListener("click", action); actions.append(node);
    };
    if (!on) button("Agree to texts from Seats", () => { void change("/v1/consent/web", "Texts are on. Reply STOP or use this screen to stop them."); });
    if (on) button("Stop texts", () => { void change("/v1/consent/stop", "Texts are stopped. Seats will not text this number."); });
  }

  async function load(after?: string) {
    if (!current()) return;
    if (!after) say("Checking your text-message choice…");
    const result = await send("GET", "/v1/consent/mine");
    if (!current()) return;
    const value = result?.status === 200 && result.body && typeof result.body === "object" ? (result.body as { value?: unknown }).value : null;
    if (!Array.isArray(value) || !value.every(row => row && typeof row === "object" && typeof (row as ConsentRow).phone === "string"
      && ["given", "stopped", "disputed"].includes((row as ConsentRow).state))) {
      say("Your text-message choice could not be checked. Try again."); return;
    }
    render(value as ConsentRow[]);
    say(after ?? "This is your current choice.");
  }

  async function change(path: string, done: string) {
    if (!current()) return;
    if (pending > 0) { say("Wait for the previous change to finish, then try again."); return; }
    for (const control of actions.querySelectorAll("button")) control.disabled = true;
    const result = await send("POST", path);
    if (!current()) return;
    await load(result?.status === 200 ? done
      : result?.status === 422 ? "There is no verified phone number on your record yet."
      : "That change could not be saved. Check your current choice and try again.");
  }

  void load();
  return {
    hasUncertainIntent: () => pending > 0,
    clear() { live = false; root.replaceChildren(); },
    dispose() { live = false; root.replaceChildren(); },
  };
}
