import { EntryError, type AccountClient, type FactPatch } from "../features/account/client.ts";

export interface FactsAttempt { personId: string; expectedRevision: number; patch: FactPatch }
/** Observe the actual account client, including JSON and the controller's
 * post-save read. A lost revision-guarded PATCH is never automatically replayed. */
export function guardFactsActivity(base: AccountClient, changed: () => void = () => {}) {
  let live = true, pending = false, awaitingRead = false, uncertain = false, reconciling = false, sent = false;
  let original: FactsAttempt | null = null;
  const notify = () => { if (live) changed(); };
  const client: AccountClient = { ...base,
    async updateFacts(personId, expectedRevision, patch) {
      if (!live || pending || awaitingRead || uncertain || reconciling) throw new EntryError(409);
      original = { personId, expectedRevision, patch: structuredClone(patch) };
      pending = true; sent = false; notify();
      try {
        const result = await base.updateFacts(personId, expectedRevision, structuredClone(original.patch));
        if (!live) throw new EntryError(0);
        if (!result || !Number.isSafeInteger(result.revision) || result.revision !== expectedRevision + 1) throw new EntryError(502);
        // The real facts controller now performs its follow-up authorized read.
        awaitingRead = true; return result;
      } catch (error) {
        if (live) {
          const refused = error instanceof EntryError && [400, 401, 403, 404, 409, 422].includes(error.status);
          uncertain = sent && !refused;
          if (!uncertain) original = null;
        }
        throw error;
      } finally { pending = false; notify(); }
    },
    async facts(personId) {
      const completesSave = awaitingRead && original?.personId === personId;
      const minimumRevision = completesSave ? original!.expectedRevision + 1 : null;
      try {
        const facts = await base.facts(personId);
        if (!live || (minimumRevision !== null && (!facts || facts.personId !== personId
          || !Number.isSafeInteger(facts.revision) || facts.revision < minimumRevision))) throw new EntryError(502);
        return facts;
      }
      finally { if (live && completesSave) { awaitingRead = false; original = null; notify(); } }
    },
  };
  return { client,
    /** Called immediately before the real scoped transport dispatches PATCH. */
    markDispatched() { if (live && pending) sent = true; },
    hasUncertainIntent: () => live && (pending || awaitingRead || uncertain || reconciling),
    originalAttempt: () => original ? structuredClone(original) : null,
    isUncertain: () => live && uncertain,
    async reconcile(): Promise<"matched" | "unresolved" | "stale"> {
      if (!live) return "stale";
      if (!uncertain || !original || pending || reconciling) return "unresolved";
      const captured = structuredClone(original); reconciling = true; notify();
      try {
        const facts = await base.facts(captured.personId);
        if (!live) return "stale";
        // A fresh later revision with the requested values establishes current
        // desired state, not attribution or a command receipt. An old revision,
        // differing values or unreadable response cannot resolve a lost PATCH.
        if (facts.personId !== captured.personId || !Number.isSafeInteger(facts.revision) || facts.revision <= captured.expectedRevision
          || facts.birthDate !== captured.patch.birthDate || facts.sex !== (captured.patch.sex ?? "unspecified")
          || facts.carSeatNeed !== (captured.patch.carSeatNeed === "not-sure" ? "unknown" : captured.patch.carSeatNeed)) return "unresolved";
        original = null; uncertain = false; return "matched";
      } catch { return live ? "unresolved" : "stale"; }
      finally { reconciling = false; notify(); }
    },
    clear() { live = false; original = null; uncertain = false; awaitingRead = false; },
  };
}
