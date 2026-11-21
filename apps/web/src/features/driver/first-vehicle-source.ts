import type { OfferTransportOptions } from "./offer-source.ts";

export function createFirstVehicleSource(transport: OfferTransportOptions) {
  let intent: { body: string; ward: string; generation: string; sent: boolean } | null = null;
  let busy = false;
  return {
    hasIntent: () => intent !== null,
    async submit(occurrenceId: string, expectedVersion: number, data: FormData) {
      const ward = transport.currentWard(), generation = transport.currentSessionGeneration();
      const live = () => !!ward && !!generation && !transport.lifecycleSignal.aborted &&
        transport.currentWard() === ward && transport.currentSessionGeneration() === generation;
      if (!ward || !generation || !live() || busy) return "unavailable";
      if (intent && (intent.ward !== ward || intent.generation !== generation)) return "unavailable";
      if (!intent) {
        const seats = data.get("seats"), positions = data.get("positions");
        if (typeof seats !== "string" || !seats || typeof positions !== "string" || !positions ||
            data.get("volunteering") !== "yes" || data.get("license") !== "yes") return "invalid_request";
        intent = { ward, generation, sent: false, body: JSON.stringify({ command_id: crypto.randomUUID(), tenant_context: ward,
          expected_version: expectedVersion, payload: { occurrence_id: occurrenceId, label: data.get("label"),
            seat_count: Number(seats), restraint_positions: Number(positions), tier: data.get("tier"),
            ...(data.get("messageLanguage") ? { message_language: data.get("messageLanguage") } : {}),
            ...(data.get("createHousehold") === "yes" ? { create_own_household_if_missing: true } : {}),
            volunteering: "driving", license_attested: true } }) };
      }
      const earlier = intent.sent;
      busy = true;
      try {
        const csrf = await transport.csrf(transport.lifecycleSignal);
        if (!csrf || !live()) {
          if (!earlier) intent = null;
          return earlier ? "uncertain" : "unavailable";
        }
        intent.sent = true;
        const response = await (transport.fetcher ?? fetch)("/v1/supply/first-vehicle", { method: "POST",
          credentials: "same-origin", redirect: "error", cache: "no-store", signal: transport.lifecycleSignal,
          headers: { "content-type": "application/json", "x-seats-ward": ward, "x-seats-csrf": csrf }, body: intent.body });
        if (!live()) return "unavailable";
        const result = await response.json();
        if (!live() || !result || typeof result.family !== "string" || response.status >= 500) return "uncertain";
        if (response.ok && (result.family === "committed" || result.family === "already_applied") &&
            typeof result.vehicleId === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(result.vehicleId) &&
            Number.isSafeInteger(result.committedVersion) && result.committedVersion > expectedVersion) {
          intent = null;
          return "saved";
        }
        if (response.ok || earlier) return "uncertain";
        intent = null;
        return "refused";
      } catch { if (!intent?.sent) intent = null; return intent ? "uncertain" : "unavailable"; } finally { busy = false; }
    },
  };
}
