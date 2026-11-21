/** Canonical pure answer rules extracted without semantic changes. */
import type { ConfirmationPhase } from "./results.ts";

export type AnswerValue = "yes" | "no";
export interface AnswerRecord {
  personId: string;
  value: AnswerValue;
  answeredBy: string;
  receivedAt: Date;
  seq: number;
}

export interface RiderStanding {
  personId: string;
  effective: AnswerValue | null;
  /** When this rider became coming: their effective YES, or the request itself when it confirmed. */
  comingSince: Date | null;
}

function latest(answers: readonly AnswerRecord[]): AnswerRecord | undefined {
  return [...answers].sort((a, b) => a.receivedAt.getTime() - b.receivedAt.getTime() || a.seq - b.seq).at(-1);
}

/**
 * `rule.own_answer`. An adult's own latest answer (including one phoned in and recorded by a
 * chase seat, which is still theirs) wins over any answer someone else gave about them. A child's
 * seat follows the latest answer of the adult who requested. Ordering is by receipt time.
 */
export function effectiveAnswer(
  personId: string,
  isChild: boolean,
  requesterId: string,
  answers: readonly AnswerRecord[],
): AnswerRecord | undefined {
  const aboutPerson = answers.filter((answer) => answer.personId === personId);
  if (!isChild) {
    const own = latest(aboutPerson.filter((answer) => answer.answeredBy === personId));
    if (own) {
      return own;
    }
    return latest(aboutPerson.filter((answer) => answer.answeredBy !== personId));
  }
  return latest(aboutPerson.filter((answer) => answer.answeredBy === requesterId));
}

export function riderStandings(input: {
  riders: readonly string[];
  facts: ReadonlyMap<string, { isChild: boolean }>;
  requesterId: string;
  answers: readonly AnswerRecord[];
  phase: ConfirmationPhase;
  receivedAt: Date;
  /** Set when a cancelled Sunday was restored: nothing received before it counts (BL-026 G2). */
  freshFrom?: Date | null;
}): RiderStanding[] {
  const fresh = input.freshFrom ?? null;
  const answers = fresh ? input.answers.filter((answer) => answer.receivedAt.getTime() >= fresh.getTime()) : input.answers;
  const requestCounts = !fresh || input.receivedAt.getTime() >= fresh.getTime();
  return input.riders.map((personId) => {
    const isChild = input.facts.get(personId)?.isChild;
    // Unknown facts cannot select adult/child answer authority or confirm a seat.
    if (typeof isChild !== "boolean") {
      return { personId, effective: null, comingSince: null };
    }
    const answer = effectiveAnswer(personId, isChild, input.requesterId, answers);
    if (answer) {
      return { personId, effective: answer.value, comingSince: answer.value === "yes" ? answer.receivedAt : null };
    }
    // `rule.request_as_confirmation`: a request received after the ask is the confirmation.
    const requestConfirms = requestCounts && input.phase !== "before_ask";
    return { personId, effective: null, comingSince: requestConfirms ? input.receivedAt : null };
  });
}

