import type { OfferTransportOptions } from "./offer-source.ts";

export interface WithdrawalTarget { occurrenceId: string; offerId: string; expectedVersion: number }
export type WithdrawalResult = { kind: "saved"; offerId: string; version: number }
  | { kind: "refused"; family: string } | { kind: "uncertain" } | { kind: "pending" };
export interface WithdrawalSource {
  withdraw(target: WithdrawalTarget): Promise<WithdrawalResult>;
  hasUncertainIntent(): boolean;
}
const uuid = (value: unknown): value is string => typeof value === "string"
  && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/** A browser-selected own offer is a question for the server, never publication
 * custody or permission. One uncertain command keeps its exact body and URL. */
export function createWithdrawalSource(options: OfferTransportOptions): WithdrawalSource {
  const send = options.fetcher ?? fetch;
  let busy = false;
  let intent: { ward: string; generation: string; signature: string; body: string; url: string;
    offerId: string; expectedVersion: number; commandId: string; sent: boolean } | null = null;
  return {
    hasUncertainIntent: () => intent !== null,
    async withdraw(target) {
      if (busy) return { kind: "pending" };
      const ward = options.currentWard(), generation = options.currentSessionGeneration();
      if (!uuid(ward) || !generation || options.lifecycleSignal.aborted) return { kind: "refused", family: "forbidden" };
      // Snapshot primitives before CSRF or transport awaits; do not read target again.
      const { occurrenceId, offerId, expectedVersion } = target;
      if (!uuid(occurrenceId) || !uuid(offerId) || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0)
        return { kind: "refused", family: "invalid_request" };
      const payload = { occurrence_id: occurrenceId.toLowerCase(), offer_id: offerId.toLowerCase() };
      const signature = JSON.stringify({ expected_version: expectedVersion, payload });
      if (intent && (intent.ward !== ward || intent.generation !== generation || intent.signature !== signature))
        return { kind: "refused", family: "resolve_previous_withdrawal" };
      if (!intent) {
        const commandId = options.newCommandId?.() ?? crypto.randomUUID();
        if (!uuid(commandId)) return { kind: "refused", family: "invalid_request" };
        intent = { ward, generation, signature, offerId: payload.offer_id, expectedVersion, commandId, sent: false,
          url: `/v1/supply/offers/${encodeURIComponent(payload.offer_id)}/withdraw`,
          body: JSON.stringify({ command_id: commandId, tenant_context: ward, expected_version: expectedVersion, payload }) };
      }
      const active = intent, earlier = active.sent;
      const current = () => !options.lifecycleSignal.aborted && options.currentWard() === ward
        && options.currentSessionGeneration() === generation;
      busy = true;
      try {
        const token = await options.csrf(options.lifecycleSignal);
        if (!current()) return { kind: "refused", family: "forbidden" };
        if (!token) {
          if (!earlier) intent = null;
          return earlier ? { kind: "uncertain" } : { kind: "refused", family: "csrf_unavailable" };
        }
        active.sent = true;
        const response = await send(active.url, { method: "POST", credentials: "same-origin", cache: "no-store", redirect: "error",
          signal: options.lifecycleSignal, headers: { "content-type": "application/json", "x-seats-ward": ward, "x-seats-csrf": token }, body: active.body });
        const raw: unknown = await response.json();
        if (!current()) return { kind: "refused", family: "forbidden" };
        if (!object(raw) || typeof raw.family !== "string") return { kind: "uncertain" };
        if (response.ok && ["committed", "already_applied"].includes(raw.family)) {
          if (raw.offerId !== active.offerId || raw.commandId !== active.commandId
            || !Number.isSafeInteger(raw.committedVersion) || Number(raw.committedVersion) <= active.expectedVersion)
            return { kind: "uncertain" };
          intent = null;
          return { kind: "saved", offerId: active.offerId, version: Number(raw.committedVersion) };
        }
        // A later denial is not proof that the first dispatch did not commit.
        if (response.status >= 500 || response.ok || earlier) return { kind: "uncertain" };
        intent = null;
        return { kind: "refused", family: raw.family };
      } catch {
        if (!current()) return { kind: "refused", family: "forbidden" };
        if (active.sent) return { kind: "uncertain" };
        intent = null;
        return { kind: "refused", family: "temporarily_unavailable" };
      } finally { if (!active.sent) intent = null; busy = false; }
    },
  };
}
