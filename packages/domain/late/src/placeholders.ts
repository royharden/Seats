/**
 * Named stand-ins for packages that are not in this checkout.
 * PLACEHOLDER WP-05, WP-06, and WP-07. A later hardening pass replaces these stubs.
 * Do not import another lead's uncommitted tree.
 */

export const WP05_PLACEHOLDER = "placeholder:WP-05" as const;
export const WP06_PLACEHOLDER = "placeholder:WP-06" as const;
export const WP07_PLACEHOLDER = "placeholder:WP-07" as const;

export type RouteVerdict = "allow" | "deny" | "missing_fact";

export interface Wp05RouteInput {
  progress: "known" | "unknown";
  departed: boolean;
  routeOrigin: "remaining" | "morning";
  supportAllows: boolean | null;
}

export interface Wp05RouteAnswer {
  source: typeof WP05_PLACEHOLDER;
  verdict: RouteVerdict;
  progress: "known" | "unknown";
  departed: boolean;
  routeOrigin: "remaining" | "morning";
}

/** PLACEHOLDER WP-05. The real policy and matcher own this decision. */
export function placeholderWp05(input: Wp05RouteInput): Wp05RouteAnswer {
  let verdict: RouteVerdict = "allow";
  if (input.progress === "unknown") verdict = "missing_fact";
  else if (input.supportAllows === null) verdict = "missing_fact";
  else if (!input.supportAllows || (input.departed && input.routeOrigin === "morning")) verdict = "deny";
  return {
    source: WP05_PLACEHOLDER,
    verdict,
    progress: input.progress,
    departed: input.departed,
    routeOrigin: input.routeOrigin,
  };
}

export interface QuietInterval {
  start: string;
  end: string;
}

export interface Wp06ClockAnswer {
  source: typeof WP06_PLACEHOLDER;
  now: string;
  quiet: QuietInterval | null;
  duringQuiet: boolean;
}

/** PLACEHOLDER WP-06. The real clock and quiet-hours package own this boundary. */
export function placeholderWp06(now: string, quiet: QuietInterval | null): Wp06ClockAnswer {
  const time = Date.parse(now);
  if (Number.isNaN(time)) {
    throw new Error("PLACEHOLDER WP-06 clock value must be an instant");
  }
  const duringQuiet = quiet !== null && time >= Date.parse(quiet.start) && time < Date.parse(quiet.end);
  return { source: WP06_PLACEHOLDER, now, quiet, duringQuiet };
}

export interface Wp07AssignmentAnswer {
  source: typeof WP07_PLACEHOLDER;
  requestId: string;
  assignedDriverId: string | null;
  returnAssigned: boolean;
}

/** PLACEHOLDER WP-07. The real Sunday dispatch book owns the published assignment. */
export function placeholderWp07(input: {
  requestId: string;
  assignedDriverId: string | null;
  returnAssigned: boolean;
}): Wp07AssignmentAnswer {
  return { source: WP07_PLACEHOLDER, ...input };
}
