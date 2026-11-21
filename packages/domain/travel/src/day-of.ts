export interface Occupant {
  personId: string;
  age: number;
  ownAnswerKeepsSeat: boolean;
}

export interface PartyRelease {
  personId: string;
  inChosenScope: boolean;
}

export type ActorRole = "driver" | "rider" | "leader" | "timer";

export interface Actor {
  role: ActorRole;
  personId: string;
}

export interface DayCommandResult {
  code: "committed" | "forbidden" | "leaders_only" | "alerted" | "unchanged";
  notBoarded: boolean;
  driverOfferStarted: boolean;
  outboundCancelled: boolean;
  leadersAlerted: boolean;
  visible: Record<string, string>;
}

function ok(visible: Record<string, string>, extra: Partial<DayCommandResult> = {}): DayCommandResult {
  return {
    code: "committed",
    notBoarded: false,
    driverOfferStarted: false,
    outboundCancelled: false,
    leadersAlerted: false,
    visible,
    ...extra,
  };
}

/** Only the assigned driver marks not boarded. A timer or rider report cannot. */
export function markNotBoarded(actor: Actor, assignedDriverId: string): DayCommandResult {
  if (actor.role !== "driver" || actor.personId !== assignedDriverId) {
    return {
      code: "forbidden",
      notBoarded: false,
      driverOfferStarted: false,
      outboundCancelled: false,
      leadersAlerted: false,
      visible: { reason: "only the assigned driver marks not boarded" },
    };
  }
  return ok({ riderState: "not boarded" }, { notBoarded: true });
}

/** The suggested wait alerts leaders. It never creates a not-boarded fact. */
export function suggestedWaitElapsed(): DayCommandResult {
  return {
    code: "alerted",
    notBoarded: false,
    driverOfferStarted: false,
    outboundCancelled: false,
    leadersAlerted: true,
    visible: { driverText: "wait is over", leaderText: "suggested wait ended" },
  };
}

export interface SupportCheck {
  allowed: boolean;
  strandedPersonIds: string[];
}

/** A remaining minor needs someone aged 13 or older aboard besides the driver. */
export function remainingSupport(occupants: readonly Occupant[]): SupportCheck {
  const agesAreFinite = occupants.every((person) => Number.isFinite(person.age));
  const supporters = occupants.filter((person) => person.age >= 13);
  const minors = occupants.filter((person) => person.age < 13);
  if (minors.length === 0) return { allowed: agesAreFinite, strandedPersonIds: [] };
  if (supporters.length === 0) {
    return { allowed: false, strandedPersonIds: minors.map((person) => person.personId) };
  }
  return { allowed: agesAreFinite, strandedPersonIds: [] };
}

export function applySupportBlock(personIds: readonly string[]): DayCommandResult {
  return {
    code: "leaders_only",
    notBoarded: false,
    driverOfferStarted: false,
    outboundCancelled: false,
    leadersAlerted: true,
    visible: {
      requesterStatus: "with leaders",
      driverText: "You can't take this rider alone. Leaders have been told.",
      board: "pickup blocked by policy",
      stranded: personIds.join(","),
    },
  };
}

/** After the meeting starts, return changes are leaders-only. No driver auction starts. */
export function requestReturnChange(actor: Actor, meetingStartedFlag: boolean): DayCommandResult {
  if (!meetingStartedFlag || actor.role === "leader") {
    return ok({ accepted: actor.role === "leader" ? "leader change" : "before meeting" });
  }
  return {
    code: "leaders_only",
    notBoarded: false,
    driverOfferStarted: false,
    outboundCancelled: false,
    leadersAlerted: true,
    visible: {
      riderText: "Leaders handle return changes after the meeting starts.",
      times: "unchanged",
    },
  };
}

export function driverCannotWait(): DayCommandResult {
  return {
    code: "alerted",
    notBoarded: false,
    driverOfferStarted: false,
    outboundCancelled: false,
    leadersAlerted: true,
    visible: { leaderText: "driver cannot wait" },
  };
}

/** Releasing a return does not cancel the outbound leg, riders outside the chosen scope, or an adult's own kept seat. */
export function releaseReturn(
  party: readonly (PartyRelease & { ownAnswerKeepsSeat: boolean })[],
): DayCommandResult {
  const released = party
    .filter((person) => person.inChosenScope && !person.ownAnswerKeepsSeat)
    .map((person) => person.personId);
  const kept = party
    .filter((person) => !person.inChosenScope || person.ownAnswerKeepsSeat)
    .map((person) => person.personId);
  return ok(
    { released: released.join(","), kept: kept.join(","), outbound: "unchanged" },
    { leadersAlerted: true },
  );
}

/** A started trip cannot change its destination in the app. */
export function editDestination(tripStarted: boolean): DayCommandResult {
  if (!tripStarted) return ok({ destination: "editable before the trip" });
  return {
    code: "forbidden",
    notBoarded: false,
    driverOfferStarted: false,
    outboundCancelled: false,
    leadersAlerted: false,
    visible: {
      riderText: "Contact the driver or leaders by phone. The destination cannot be changed mid-trip.",
    },
  };
}

/** A rider report is not an upheld no-show and is not completion or attendance. */
export function reportDriverNoShow(): DayCommandResult {
  return ok(
    {
      leg: "driver no-show reported",
      upheld: "false",
      completed: "false",
      attendance: "false",
    },
    { leadersAlerted: true },
  );
}

export function upholdNoShow(actor: Actor): DayCommandResult {
  if (actor.role !== "leader") {
    return {
      code: "forbidden",
      notBoarded: false,
      driverOfferStarted: false,
      outboundCancelled: false,
      leadersAlerted: false,
      visible: { reason: "a leader upholds a no-show under their own name" },
    };
  }
  return ok({ upheld: "true", servedSunday: "stops for this driver", pastPlans: "unchanged" });
}

/** A stale near-arrival notice expires instead of sending after the pickup. */
export function nearArrival(sentAt: string, now: string, pickupPassed: boolean): { send: boolean; state: "sent" | "expired" } {
  // Unverified time has no valid send window in this existing result contract.
  if (typeof sentAt !== "string" || typeof now !== "string") return { send: false, state: "expired" };
  const ageMs = Date.parse(now) - Date.parse(sentAt);
  const fifteenMinutes = 15 * 60 * 1000;
  if (pickupPassed || !Number.isFinite(ageMs) || ageMs < 0 || ageMs >= fifteenMinutes) return { send: false, state: "expired" };
  return { send: true, state: "sent" };
}

export type ContactAudience = "adult_consented" | "minor" | "assisted" | "unconsenting" | "grant_ended";

/** The driver sees a minor's guardian, never the minor. A closed grant hides the address and number. */
export function contactProjection(audience: ContactAudience): { phone: string; address: string; textRecipient: string } {
  if (audience === "grant_ended") {
    return { phone: "hidden", address: "hidden", textRecipient: "none" };
  }
  if (audience === "minor") {
    return { phone: "guardian", address: "stop", textRecipient: "guardian" };
  }
  if (audience === "assisted") {
    return { phone: "companionship", address: "stop", textRecipient: "companionship" };
  }
  if (audience === "unconsenting") {
    return { phone: "hidden", address: "stop", textRecipient: "none" };
  }
  return { phone: "rider_if_allowed", address: "stop", textRecipient: "rider" };
}

/** Not boarded does not cancel the return. The return stays until the rider or a leader releases it. */
export function returnAfterNotBoarded(): { returnAssigned: boolean; completed: boolean; attendance: boolean } {
  return { returnAssigned: true, completed: false, attendance: false };
}

export interface RescueDecision {
  code: "late_offer" | "leaders_only";
  driverOfferStarted: boolean;
  requiresDriverYes: boolean;
}

/** A return rescue is leaders-only. An outbound rescue after late close is also leaders-only. */
export function rescuePath(leg: "outbound" | "return", now: string, lateClose: string): RescueDecision {
  const nowMs = typeof now === "string" ? Date.parse(now) : NaN;
  const lateCloseMs = typeof lateClose === "string" ? Date.parse(lateClose) : NaN;
  if (leg === "return" || !Number.isFinite(nowMs) || !Number.isFinite(lateCloseMs) || nowMs >= lateCloseMs) {
    return { code: "leaders_only", driverOfferStarted: false, requiresDriverYes: false };
  }
  return { code: "late_offer", driverOfferStarted: true, requiresDriverYes: true };
}

export interface CompletionEntry {
  legId: string;
  state: string;
  actorId: string;
  at: string;
  reason: string | null;
}

/** A correction appends a new entry. It does not rewrite the earlier record or past plans. */
export function correctCompletion(
  history: readonly CompletionEntry[],
  correction: CompletionEntry,
): { history: CompletionEntry[]; pastPlansRewritten: false } {
  return { history: history.concat(correction), pastPlansRewritten: false };
}
