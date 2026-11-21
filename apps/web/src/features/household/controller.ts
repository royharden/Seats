import { ENTRY_UNAVAILABLE, parsePersonFacts, type AccountClient, type FactPatch, type PersonFacts } from "../account/client.ts";

export type FactsState = { busy: boolean; message: string; facts?: PersonFacts };
export function createFactsController(client: AccountClient, personId: string, changed: (state: Readonly<FactsState>) => void) {
  let state: FactsState = { busy: false, message: "Load current traveler facts." };
  let generation = 0; let live = true;
  const publish = () => { if (live) changed({ ...state }); };
  async function run(work: (sequence: number) => Promise<void>) {
    if (!live || state.busy) return;
    const sequence = ++generation;
    // Remove old facts before any reauthorization; a failing network never authorizes a cache.
    state = { busy: true, message: "Checking current access…" }; publish();
    try { await work(sequence); }
    catch { if (live && generation === sequence) state = { busy: false, message: ENTRY_UNAVAILABLE }; }
    if (live && generation === sequence) { state = { ...state, busy: false }; publish(); }
  }
  async function load(sequence: number, message: string) {
    const facts = await client.facts(personId);
    if (!live || generation !== sequence) return;
    state = { busy: true, facts: parsePersonFacts(facts, personId), message };
  }
  publish();
  return {
    get state(): Readonly<FactsState> { return { ...state }; },
    refresh: () => run((sequence) => load(sequence, "Current traveler facts loaded.")),
    save(patch: FactPatch) {
      const revision = state.facts?.revision;
      if (revision === undefined) return Promise.resolve();
      return run(async (sequence) => {
        await client.updateFacts(personId, revision, patch);
        if (!live || generation !== sequence) return;
        await load(sequence, "Traveler facts saved. Existing booked pickup details are unchanged.");
      });
    },
    clear() { ++generation; state = { busy: false, message: "Load current traveler facts." }; publish(); },
    dispose() { ++generation; state = { busy: false, message: "" }; live = false; },
  };
}
