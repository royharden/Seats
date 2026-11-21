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
  const publish = () => { if (live) changed({ ...state }); };
  const erase = () => { challengeId = undefined; statusToken = undefined; };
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
  publish();
  return {
    get state(): Readonly<EntryState> { return { ...state }; },
    select(flow: EntryFlow) {
      ++generation; challengeId = undefined;
      state = { phase: statusToken ? "waiting" : "entry", flow, authenticated: false, busy: false, message: "Choose sign up or sign in." };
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
          const profile = await client.me();
          if (current(sequence)) state = { ...state, phase: "member", profile, message: "Community access confirmed. Complete the setup for your chosen roles." };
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
      if (!statusToken) return Promise.resolve();
      const token = statusToken;
      return run(async () => {
        const sequence = generation;
        const result = await client.joinStatus(token);
        if (current(sequence)) setStatus(result);
      });
    },
    accept(roles: { rider: boolean; driver: boolean }) {
      if (!statusToken || !state.authenticated || state.phase !== "approved") return Promise.resolve();
      const token = statusToken;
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
