/**
 * Helper status for the leader panel (BL-030 A4).
 *
 * "working" only when the last check is within the staleness window and succeeded.
 * "unavailable" with the time the failure started when the last check is recent and failed.
 * "status unknown" with the last check time when the last check is older than the window (or
 * missing, or in the future). Never "working" from an old check.
 *
 * The window is a required input: Roy's proposed 5-minute "status unknown" limit is not yet an
 * accepted value, so no default is baked in here.
 */

import { parseInstant } from "./types.ts";

export interface HelperStatusInput {
  lastSuccessAt: string | null;
  lastCheckAt: string | null;
  /** First failed check after the last success, when known. */
  failingSince?: string | null;
  now: string;
  staleAfterMinutes: number;
}

export type HelperStatus =
  | { state: "working"; label: "working"; lastCheckAt: string }
  | { state: "unavailable"; label: "unavailable"; since: string | null; lastSuccessAt: string | null; lastCheckAt: string }
  | { state: "status_unknown"; label: "status unknown"; lastCheckAt: string | null };

export function helperStatus(input: HelperStatusInput): HelperStatus {
  if (!(Number.isFinite(input.staleAfterMinutes) && input.staleAfterMinutes > 0)) {
    throw new Error("staleAfterMinutes must be a positive number");
  }
  const nowMs = parseInstant(input.now, "now");
  if (input.lastCheckAt === null) return { state: "status_unknown", label: "status unknown", lastCheckAt: null };
  const checkMs = parseInstant(input.lastCheckAt, "lastCheckAt");
  const ageMs = nowMs - checkMs;
  if (ageMs < 0 || ageMs > input.staleAfterMinutes * 60_000) {
    return { state: "status_unknown", label: "status unknown", lastCheckAt: input.lastCheckAt };
  }
  const successMs = input.lastSuccessAt === null ? null : parseInstant(input.lastSuccessAt, "lastSuccessAt");
  if (successMs !== null && successMs >= checkMs) return { state: "working", label: "working", lastCheckAt: input.lastCheckAt };
  const since = input.failingSince ?? null;
  if (since !== null) parseInstant(since, "failingSince");
  return { state: "unavailable", label: "unavailable", since, lastSuccessAt: input.lastSuccessAt, lastCheckAt: input.lastCheckAt };
}
