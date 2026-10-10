/** Typed outcomes for WP-02 commands and reads. A refusal carries only what the actor may know. */
export type RefusalFamily =
  | "forbidden"
  | "missing_fact"
  | "known_policy_denial"
  | "version_conflict"
  | "not_found"
  | "invalid";

export interface Refusal {
  ok: false;
  family: RefusalFamily;
  reason: string;
  message: string;
}

export interface Ok<T> {
  ok: true;
  value: T;
}

export type Result<T> = Ok<T> | Refusal;

export function ok<T>(value: T): Ok<T> {
  return { ok: true, value };
}

export function refuse(family: RefusalFamily, reason: string, message: string): Refusal {
  return { ok: false, family, reason, message };
}

/** Throws on a refusal. For tests and internal steps that already checked authority. */
export function must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`${result.family}/${result.reason}: ${result.message}`);
  return result.value;
}
