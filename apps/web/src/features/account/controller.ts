import { ENTRY_UNAVAILABLE, type AccountClient, type EntryFlow, type JoinState, type OwnProfile } from "./client.ts";

export type EntryState = {
  phase: "entry" | "code" | "join" | JoinState | "member" | "unavailable";
  flow: EntryFlow; busy: boolean; authenticated: boolean; message: string; profile?: OwnProfile;
};

/** No public state contains the challenge or approval token. Sequence guards discard late responses. */
export function createEntryController(client: AccountClient, changed: (state: Readonly<EntryState>) => void) {
  let state: EntryState = { phase: "entry", flow: "signup", busy: false, authenticated: false, message: "Choose sign up or sign in." };
  let generation = 0;
  let live = true;
  let challengeId: string | undefined;
  let statusToken: string | undefined;
  // True when the server found this signed-in person's own open join request (they came back
  // without the page that held the status token). The server looks it up again on every use.
  let ownJoin = false;
  const publish = () => { if (live) changed({ ...state }); };
  const erase = () => { challengeId = undefined; statusToken = undefined; ownJoin = false; };
  async function run(work: () => Promise<void>) {
    if (!live || state.busy) return;
    const sequence = ++generation;
    state = { ...state, busy: true, profile: undefined };
    publish();
    // Each action returns a state setter guarded against clear/dispose/reset during the await.
    try { await work(); }
    catch {
      if (live && sequence === generation) {
        erase();
        state = { phase: "unavailable", flow: state.flow, authenticated: false, busy: false, message: ENTRY_UNAVAILABLE };
      }
    }
    if (live && sequence === generation) { state = { ...state, busy: false }; publish(); }
  }
  const current = (sequence: number) => live && generation === sequence;
  const setStatus = (result: { state: JoinState; message: string }) => {
    state = { ...state, phase: result.state, message: result.message, profile: undefined };
  };
  /** The server's answer about the signed-in person's own request; null when none is open. */
  const openOwn = (mine: Awaited<ReturnType<AccountClient["ownJoin"]>>) =>
    mine.state === "none" ? null : { state: mine.state, message: mine.message };
  publish();
  return {
    get state(): Readonly<EntryState> { return { ...state }; },
    select(flow: EntryFlow) {
      ++generation; challengeId = undefined;
      state = { phase: statusToken ? "waiting" : "entry", flow, authenticated: false, busy: false, message: "Choose sign up or sign in." }; ownJoin = false;
      publish();
    },
    start(input: { flow: EntryFlow; phone: string }) {
      return run(async () => {
        const sequence = generation;
        const result = await client.start(input);
        if (!current(sequence)) return;
        if (result.status !== "code-requested" || !result.challengeId) throw new Error("invalid response");
        challengeId = result.challengeId;
        state = { phase: "code", flow: input.flow, busy: true, authenticated: false, message: "If this number can continue, enter its phone code." };
      });
    },
    verify(code: string) {
      if (!challengeId) return Promise.resolve();
      const challenge = challengeId;
      return run(async () => {
        const sequence = generation;
        await client.verify({ challengeId: challenge, code });
        if (!current(sequence)) return;
        challengeId = undefined;
        state = { phase: "join", flow: state.flow, busy: true, authenticated: true, message: "Phone sign-in does not grant community membership or complete rider or driver setup." };
        if (statusToken) {
          const result = await client.joinStatus(statusToken);
          if (current(sequence)) setStatus(result);
        } else if (state.flow === "signin") {
          let profile: OwnProfile;
          try { profile = await client.me(); }
          catch (error) {
            // Not a member. An applicant who lost the page is shown their own request instead of a dead end.
            const mine = await client.ownJoin();
            if (!current(sequence)) return;
            const found = openOwn(mine);
            if (!found) throw error;
            ownJoin = true; setStatus(found); return;
          }
          if (current(sequence)) state = { ...state, phase: "member", profile, message: "Community access confirmed. Complete the setup for your chosen roles." };
        } else {
          // Signing up again with a number that already has an open request returns to that request.
          // If the question cannot be answered the join form stays, exactly as before.
          const mine = await client.ownJoin().catch(() => null);
          const found = mine && openOwn(mine);
          if (current(sequence) && found) { ownJoin = true; setStatus(found); }
        }
      });
    },
    submitJoin(input: Parameters<AccountClient["submitJoin"]>[0]) {
      return run(async () => {
        const sequence = generation;
        const result = await client.submitJoin(input);
        if (!current(sequence)) return;
        if (!result.statusToken) throw new Error("invalid response");
        statusToken = result.statusToken;
        state = { ...state, phase: "waiting", message: result.message, profile: undefined };
      });
    },
    checkApproval() {
      if (!statusToken && !ownJoin) return Promise.resolve();
      const token = statusToken;
      return run(async () => {
        const sequence = generation;
        if (token) { const result = await client.joinStatus(token); if (current(sequence)) setStatus(result); return; }
        const mine = await client.ownJoin();
        if (!current(sequence)) return;
        const found = openOwn(mine);
        if (found) setStatus(found);
        // The request is no longer open (declined, or already accepted elsewhere): back to the join form.
        else { ownJoin = false; state = { ...state, phase: "join", message: mine.message, profile: undefined }; }
      });
    },
    accept(roles: { rider: boolean; driver: boolean }) {
      if ((!statusToken && !ownJoin) || !state.authenticated || state.phase !== "approved") return Promise.resolve();
      const token = statusToken ?? null;
      return run(async () => {
        const sequence = generation;
        await client.acceptJoin(token, roles);
        if (!current(sequence)) return;
        const profile = await client.me();
        if (!current(sequence)) return;
        erase();
        state = { ...state, phase: "member", profile, message: "Community membership confirmed. Rider and driver setup are separate next steps." };
      });
    },
    refresh() {
      return run(async () => {
        const sequence = generation;
        const profile = await client.me();
        if (current(sequence)) state = { phase: "member", flow: "signin", busy: true, authenticated: true, message: "Community access confirmed. Complete the setup for your chosen roles.", profile };
      });
    },
    clear() { ++generation; erase(); state = { phase: "entry", flow: "signup", busy: false, authenticated: false, message: "Choose sign up or sign in." }; publish(); },
    dispose() { ++generation; erase(); state = { phase: "entry", flow: "signup", busy: false, authenticated: false, message: "" }; live = false; },
  };
}
