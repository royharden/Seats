import { offerWaitMs } from "./phase.ts";
import { databaseTimestampMicros } from "../../../shared/src/database-clock.ts";

export type OfferStatus =
  | "queued"
  | "targeted"
  | "farm_out"
  | "accepted"
  | "lost"
  | "expired"
  | "revoked";

export type RouteVerdict = "allow" | "deny" | "missing_fact";

export interface InsertionOffer {
  offerId: string;
  requestId: string;
  driverId: string;
  promptId: string;
  version: number;
  status: OfferStatus;
  targetedAt: string | null;
  waitUntil: string | null;
  /** Stored, validated offered window. Legacy pure fixtures may omit it. */
  pickupWindow?: string;
}

export interface YesCommand {
  commandId: string;
  actorId: string;
  offerId: string;
  /** Exact addressed context; absence is refused, never inferred from offerId. */
  promptId?: string;
  payloadDigest: string;
  receiptAt: string;
  expectedOfferVersion: number;
  expectedInputVersion: number;
  expectedProgressVersion: number;
}

export interface Commitment {
  requestId: string;
  offerId: string;
  driverId: string;
  pickupWindow: string;
  commandId: string;
}

export type ResultCode =
  | "committed"
  | "already_applied"
  | "idempotency_conflict"
  | "version_conflict"
  | "forbidden"
  | "missing_fact"
  | "known_policy_denial"
  | "cutoff_closed"
  | "offer_no_longer_available"
  | "already_covered"
  | "time_unverified";

export interface CommandResult {
  commandId: string;
  code: ResultCode;
  requestId: string | null;
  /** Facts this actor may see. A loss never includes another person's name, phone, or address. */
  visible: Record<string, string>;
}

export interface InsertionState {
  now: string;
  direction?: "outbound" | "return";
  meetingStart?: string;
  lateClose: string;
  inputVersion: number;
  progressVersion: number;
  progress: "known" | "unknown";
  departed: boolean;
  routeOrigin: "remaining" | "morning";
  routeVerdict: RouteVerdict;
  announcedCommitmentsUnchanged: boolean;
  offers: InsertionOffer[];
  commitments: Commitment[];
  receipts: Record<string, { digest: string; result: CommandResult }>;
  noticesPending: string[];
}

export interface OpenRequest {
  requestId: string;
  status: "open" | "withdrawn" | "silent";
  flagged: boolean;
  openedAt: string;
}

export function orderOpenRequests(requests: readonly OpenRequest[]): OpenRequest[] {
  return requests
    .filter((request) => request.status === "open")
    .slice()
    .sort((left, right) => {
      if (left.flagged !== right.flagged) return left.flagged ? -1 : 1;
      return left.openedAt.localeCompare(right.openedAt) || left.requestId.localeCompare(right.requestId);
    });
}

export function waitUntilFor(targetedAt: string, lateClose: string): string {
  return new Date(Date.parse(targetedAt) + offerWaitMs(targetedAt, lateClose)).toISOString();
}

export interface ReplyEffect {
  offer: InsertionOffer;
  farmOutNow: boolean;
  refusal: boolean;
}

/** NO or a definite delivery failure farms out at once. Silence is neither agreement nor a penalty. */
export function noteOfferReply(
  offer: InsertionOffer,
  reply: "NO" | "delivery_failure" | "silence",
  now: string,
): ReplyEffect {
  if (reply === "silence") {
    const waiting = offer.waitUntil !== null && Date.parse(now) < Date.parse(offer.waitUntil);
    if (waiting) {
      return { offer, farmOutNow: false, refusal: false };
    }
    return {
      offer: { ...offer, status: "expired" },
      farmOutNow: true,
      refusal: false,
    };
  }
  return {
    offer: { ...offer, status: "revoked" },
    farmOutNow: true,
    refusal: false,
  };
}

function visibleLoss(): Record<string, string> {
  return { driverText: "covered" };
}

function result(
  commandId: string,
  code: ResultCode,
  requestId: string | null,
  visible: Record<string, string>,
): CommandResult {
  return { commandId, code, requestId, visible };
}

function remainingRouteFailure(state: InsertionState, command: YesCommand, requestId: string): CommandResult | null {
  // Provisional post-lock clock inputs must establish a real instant and deadline.
  // An unreadable clock cannot prove that acceptance is strictly before lateClose.
  if (
    state.progress === "unknown" ||
    databaseTimestampMicros(state.now) === null ||
    databaseTimestampMicros(state.lateClose) === null
  ) {
    return result(command.commandId, "time_unverified", requestId, {
      requestId,
      driverText: "unverified",
    });
  }
  const returnFailure = returnAcceptanceFailure(state);
  if (returnFailure) return result(command.commandId, returnFailure, requestId, {
    driverText: returnFailure === "time_unverified" ? "unverified" : "offer changed",
    leaderText: "leaders handle return changes",
  });
  if (state.departed && state.routeOrigin === "morning") {
    return result(command.commandId, "known_policy_denial", requestId, {
      requestId,
      driverText: "offer changed",
    });
  }
  if (state.routeVerdict === "missing_fact") {
    return result(command.commandId, "missing_fact", requestId, { requestId, driverText: "offer changed" });
  }
  if (state.routeVerdict === "deny") {
    return result(command.commandId, "known_policy_denial", requestId, {
      requestId,
      driverText: "offer changed",
    });
  }
  return null;
}

/** Automatic acceptance is not the separate current-authorized leader path. */
export function returnAcceptanceFailure(state: Pick<InsertionState, "direction" | "meetingStart" | "now">):
  "time_unverified" | "known_policy_denial" | null {
  if (state.direction !== "return") return null;
  const starts = databaseTimestampMicros(state.meetingStart);
  const now = databaseTimestampMicros(state.now);
  if (starts === null || now === null) return "time_unverified";
  return now >= starts ? "known_policy_denial" : null;
}

/**
 * Settle trusted YES receipts after locks.
 * The post-lock clock must be strictly before lateClose. One request gets one commitment.
 */
export function settleYes(state: InsertionState, commands: readonly YesCommand[]): InsertionState {
  const next: InsertionState = {
    ...state,
    offers: state.offers.map((offer) => ({ ...offer })),
    commitments: state.commitments.slice(),
    receipts: { ...state.receipts },
    noticesPending: state.noticesPending.slice(),
  };
  const ordered = commands.slice().sort((left, right) => {
    return left.receiptAt.localeCompare(right.receiptAt) || left.commandId.localeCompare(right.commandId);
  });

  for (const command of ordered) {
    const prior = next.receipts[command.commandId];
    if (prior) {
      const code = prior.digest === command.payloadDigest ? "already_applied" : "idempotency_conflict";
      next.receipts[command.commandId] = {
        digest: prior.digest,
        result: result(command.commandId, code, prior.result.requestId, prior.result.visible),
      };
      continue;
    }

    const offer = next.offers.find((item) => item.offerId === command.offerId);
    if (!offer) {
      next.receipts[command.commandId] = {
        digest: command.payloadDigest,
        result: result(command.commandId, "offer_no_longer_available", null, {
          driverText: "offer changed",
        }),
      };
      continue;
    }
    if (command.actorId !== offer.driverId) {
      next.receipts[command.commandId] = {
        digest: command.payloadDigest,
        result: result(command.commandId, "forbidden", offer.requestId, { driverText: "offer changed" }),
      };
      continue;
    }
    if (!command.promptId || command.promptId !== offer.promptId) {
      next.receipts[command.commandId] = {
        digest: command.payloadDigest,
        result: result(command.commandId, "offer_no_longer_available", null, {
          driverText: "offer changed",
        }),
      };
      continue;
    }
    if (
      command.expectedOfferVersion !== offer.version ||
      command.expectedInputVersion !== next.inputVersion ||
      command.expectedProgressVersion !== next.progressVersion ||
      !next.announcedCommitmentsUnchanged
    ) {
      next.receipts[command.commandId] = {
        digest: command.payloadDigest,
        result: result(command.commandId, "version_conflict", offer.requestId, {
          driverText: "offer changed",
          leaderText: "changed or unavailable",
        }),
      };
      continue;
    }

    const routeFailure = remainingRouteFailure(next, command, offer.requestId);
    if (routeFailure) {
      next.receipts[command.commandId] = { digest: command.payloadDigest, result: routeFailure };
      continue;
    }

    if (databaseTimestampMicros(next.now)! >= databaseTimestampMicros(next.lateClose)!) {
      for (const sibling of next.offers) {
        if (sibling.requestId === offer.requestId && (sibling.status === "targeted" || sibling.status === "farm_out")) {
          sibling.status = "expired";
        }
      }
      next.receipts[command.commandId] = {
        digest: command.payloadDigest,
        result: result(command.commandId, "cutoff_closed", offer.requestId, {
          driverText: "expired",
          requesterStatus: "with leaders",
        }),
      };
      continue;
    }

    if (next.commitments.some((item) => item.requestId === offer.requestId)) {
      offer.status = "lost";
      next.receipts[command.commandId] = {
        digest: command.payloadDigest,
        result: result(command.commandId, "already_covered", offer.requestId, visibleLoss()),
      };
      continue;
    }

    if (offer.status !== "targeted" && offer.status !== "farm_out") {
      next.receipts[command.commandId] = {
        digest: command.payloadDigest,
        result: result(command.commandId, "offer_no_longer_available", offer.requestId, {
          driverText: "offer changed",
        }),
      };
      continue;
    }

    offer.status = "accepted";
    for (const sibling of next.offers) {
      if (sibling.offerId !== offer.offerId && sibling.requestId === offer.requestId) {
        if (sibling.status === "targeted" || sibling.status === "farm_out") sibling.status = "lost";
      }
    }
    next.commitments.push({
      requestId: offer.requestId,
      offerId: offer.offerId,
      driverId: offer.driverId,
      pickupWindow: offer.pickupWindow ?? "offered-window",
      commandId: command.commandId,
    });
    next.noticesPending.push(`commitment:${offer.requestId}:${offer.offerId}`);
    next.receipts[command.commandId] = {
      digest: command.payloadDigest,
      result: result(command.commandId, "committed", offer.requestId, {
        requestId: offer.requestId,
        requesterStatus: "assigned",
        driverId: offer.driverId,
        pickupWindow: offer.pickupWindow ?? "offered-window",
      }),
    };
  }

  return next;
}

/** A rider YES after ordinary close and before the re-solve cutoff joins the next solve, with no driver opt-in. */
export function riderYesBeforeResolve(
  at: string,
  ordinaryClose: string,
  reSolveCutoff: string,
): { code: "joins_resolve"; driverOptInRequired: false } | { code: "not_in_window" } {
  const time = Date.parse(at);
  if (time >= Date.parse(ordinaryClose) && time < Date.parse(reSolveCutoff)) {
    return { code: "joins_resolve", driverOptInRequired: false };
  }
  return { code: "not_in_window" };
}

export type IntakeResult =
  | { code: "with_leaders"; politeReply: true; created: true }
  | { code: "refused"; created: false; leaderContact: true }
  | { code: "still_open" };

/** At and after late close, a new request reaches leaders. At request cutoff, nothing is created. */
export function intakeNewRequest(at: string, lateClose: string, requestCutoff: string): IntakeResult {
  const time = databaseTimestampMicros(at), close = databaseTimestampMicros(lateClose), cutoff = databaseTimestampMicros(requestCutoff);
  if (time === null || close === null || cutoff === null || cutoff < close) {
    return { code: "refused", created: false, leaderContact: true };
  }
  if (time < close) return { code: "still_open" };
  if (time < cutoff) return { code: "with_leaders", politeReply: true, created: true };
  return { code: "refused", created: false, leaderContact: true };
}
