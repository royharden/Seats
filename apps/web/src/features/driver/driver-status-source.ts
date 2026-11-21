import type { OfferTransportOptions } from "./offer-source.ts";

export async function saveDriverStatus(transport: OfferTransportOptions, revision: number, answer: "yes" | "no") {
  const ward = transport.currentWard(), generation = transport.currentSessionGeneration();
  const live = () => !!ward && !!generation && !transport.lifecycleSignal.aborted
    && ward === transport.currentWard() && generation === transport.currentSessionGeneration();
  if (!ward || !live()) return "stale";
  if (!Number.isSafeInteger(revision) || revision < 1 || (answer !== "yes" && answer !== "no")) return "unavailable";
  try {
    const csrf = await transport.csrf(transport.lifecycleSignal);
    if (!live()) return "stale";
    if (!csrf) return "unavailable";
    const response = await (transport.fetcher ?? fetch)("/v1/account-entry/driver-facts", {
      method: "PATCH", credentials: "same-origin", cache: "no-store", redirect: "error", signal: transport.lifecycleSignal,
      headers: { "content-type": "application/json", "x-seats-ward": ward, "x-seats-csrf": csrf },
      body: JSON.stringify({ expectedRevision: revision, fullTimeMissionary: answer === "yes" }),
    });
    if (!live()) return "stale";
    return response.ok || response.status === 409 ? "reload" : "unavailable";
  } catch { return live() ? "unavailable" : "stale"; }
}
