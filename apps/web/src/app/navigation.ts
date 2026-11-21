export interface MountedFeature {
  dispose(): void;
  clear?(): void;
  hasUncertainIntent?(): boolean;
}
/** Own one mounted feature. Ordinary navigation cannot discard a possibly-sent
 * command; security invalidation always erases it and invalidates late reads. */
export function createNavigationCoordinator(clearHost: () => void) {
  let mounted: MountedFeature | null = null, epoch = 0;
  const dispose = () => { const prior = mounted; mounted = null; try { prior?.dispose(); } finally { clearHost(); } };
  return {
    get epoch() { return epoch; },
    isCurrent(value: number) { return epoch === value; },
    held() { try { return mounted?.hasUncertainIntent?.() === true; } catch { return true; } },
    navigate(factory: (epoch: number) => MountedFeature): "mounted" | "held" | "unavailable" {
      if (this.held()) return "held";
      ++epoch;
      try { dispose(); mounted = factory(epoch); return "mounted"; }
      catch { mounted = null; clearHost(); return "unavailable"; }
    },
    securityClear() {
      ++epoch;
      try { mounted?.clear?.(); } catch { /* Still dispose and erase on a failed clear. */ }
      try { dispose(); } catch { clearHost(); }
    },
  };
}
