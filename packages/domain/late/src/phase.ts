/** Instant comparisons use caller-resolved ISO timestamps. Timezone conversion belongs to the clock owner. */

export interface LateBounds {
  ordinaryClose: string;
  reSolveCutoff: string;
  lateClose: string;
  requestCutoff: string;
  meetingStart: string;
}

export type LatePhase =
  | "ordinary"
  | "late_demand"
  | "insertion"
  | "leaders_late"
  | "intake_closed";

function ms(value: string): number {
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    throw new Error(`Unparseable instant: ${value}`);
  }
  return parsed;
}

/** Equality enters the next phase. Insertion YES must be strictly before lateClose. */
export function phaseAt(now: string, bounds: LateBounds): LatePhase {
  const time = ms(now);
  if (time < ms(bounds.ordinaryClose)) return "ordinary";
  if (time < ms(bounds.reSolveCutoff)) return "late_demand";
  if (time < ms(bounds.lateClose)) return "insertion";
  if (time < ms(bounds.requestCutoff)) return "leaders_late";
  return "intake_closed";
}

export function meetingStarted(now: string, bounds: LateBounds): boolean {
  return ms(now) >= ms(bounds.meetingStart);
}

/** Under 30 minutes to late close, the target waits half the time left. Otherwise 15 minutes. */
export function offerWaitMs(targetedAt: string, lateClose: string): number {
  const remaining = ms(lateClose) - ms(targetedAt);
  const fifteenMinutes = 15 * 60 * 1000;
  const thirtyMinutes = 30 * 60 * 1000;
  if (remaining <= 0) return 0;
  if (remaining < thirtyMinutes) return Math.floor(remaining / 2);
  return fifteenMinutes;
}

export interface QuietInterval {
  start: string;
  end: string;
}

export type DispatchDecision = "dispatch" | "defer_quiet" | "leaders_only";

/** A new late offer waits out quiet hours. Leaders handle a window that is entirely quiet. */
export function dispatchDecision(
  now: string,
  lateWindowStart: string,
  lateClose: string,
  quiet: QuietInterval | null,
): DispatchDecision {
  if (quiet && ms(quiet.start) <= ms(lateWindowStart) && ms(quiet.end) >= ms(lateClose)) {
    return "leaders_only";
  }
  if (quiet && ms(now) >= ms(quiet.start) && ms(now) < ms(quiet.end)) {
    return "defer_quiet";
  }
  return "dispatch";
}
