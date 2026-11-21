import type { LeaderPublicationClient, LeaderResponse, PreparedPublication } from "../features/leader/publication-client.ts";
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
/** Observes the actual client. Never generates IDs, modifies payloads, retries a
 * command or treats a current-plan read as resolution of a lost publication. */
export function guardPublicationActivity(base: LeaderPublicationClient) {
  let pending = 0, uncertain = false, live = true;
  let original: { prepared: PreparedPublication; commandId: string } | null = null;
  const unresolved = (): LeaderResponse => ({ status: 503, body: { family: "transaction_uncertain" } });
  const client: LeaderPublicationClient = {
    current: signal => live ? base.current(signal) : Promise.resolve({ status: 0, body: { family: "stale_session" } }),
    async prepare(version, signal) {
      if (!live || uncertain || pending > 0) return unresolved();
      pending++;
      try { return await base.prepare(version, signal); } finally { pending--; }
    },
    async publish(prepared, commandId, signal) {
      if (!live || uncertain || pending > 0) return unresolved();
      const captured = structuredClone(prepared);
      pending++;
      original = { prepared: captured, commandId };
      try {
        const response = await base.publish(structuredClone(original.prepared), original.commandId, signal);
        if (!live) return { status: 0, body: { family: "stale_session" } };
        const committed = response.status === 200 && object(response.body)
          && ["committed", "already_applied"].includes(String(response.body.family)) && typeof response.body.planId === "string";
        const refused = response.status >= 400 && response.status < 500 && object(response.body)
          && ["forbidden", "version_conflict", "idempotency_conflict", "cutoff_closed", "time_unverified", "pairing_unavailable", "invalid_request"]
            .includes(String(response.body.family));
        uncertain ||= !committed && !refused;
        if (!uncertain) original = null;
        // Normalize only an unknown publication outcome to the controller's
        // existing hold state. No positive/domain fact is manufactured.
        return uncertain ? unresolved() : response;
      } catch (error) { if (live) uncertain = true; throw error; }
      finally { pending--; }
    },
  };
  return { client, hasUncertainIntent: () => live && (pending > 0 || uncertain),
    // Memory only, for explicit future reconciliation. Reading a plan does not
    // release or replace this exact original key/body/revision tuple.
    originalPublication: () => original ? structuredClone(original) : null,
    clear() { live = false; original = null; uncertain = false; },
  };
}
