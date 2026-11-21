import type { OfferSource } from "./offer-source.ts";
import type { DriverSelfState } from "./self-source.ts";
/** Own mounted-view lifecycle. Do not unmount the form holding a possibly-sent
 * attempt for an ordinary refresh; revocation clears remain unconditional. */
export function createDriverRefreshController(source: Pick<OfferSource, "hasUncertainIntent">, view: {
  loading(): void; load(): Promise<DriverSelfState>; apply(value: DriverSelfState): void;
}) {
  let sequence = 0, live = true;
  return {
    async refresh(): Promise<"held" | "stale" | "rendered"> {
      if (!live || source.hasUncertainIntent()) return "held";
      const asked = ++sequence;
      view.loading();
      let result: DriverSelfState;
      try { result = await view.load(); } catch { result = { kind: "unavailable" }; }
      if (!live || asked !== sequence) return "stale";
      view.apply(result); return "rendered";
    },
    invalidate() { ++sequence; },
    dispose() { live = false; ++sequence; },
  };
}
