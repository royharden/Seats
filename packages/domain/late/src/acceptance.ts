import { createHash } from "node:crypto";
import { settleYes, returnAcceptanceFailure, type CommandResult, type InsertionState, type YesCommand } from "./insertion.ts";
import type { LateSql, LateScope } from "./postgres.ts";
import { databaseTimestampMicros } from "../../../shared/src/database-clock.ts";

/** Opaque server-authenticated session or verified, persisted inbound message key.
 * Never construct this reference from a body-supplied actor/tenant/receipt time.
 */
export type AcceptanceSource =
  | { kind: "session"; key: string;
      /** Server closure retaining original credential provenance. A JSON session
       * ID is not this capability. Missing callback always fails closed. */
      current?: (tx: LateSql, scope: LateScope) => Promise<{ tenantId: string; actorId: string; sessionId: string } | null> }
  | { kind: "inbound-message"; key: string };

export interface AcceptInsertionInput {
  commandId: string;
  offerId: string;
  promptId?: string;
  expectedOfferVersion: number;
  expectedInputVersion: number;
  expectedProgressVersion: number;
  expectedOccurrenceRevision?: number;
  expectedTenantVersion?: number;
}

export interface CurrentSender {
  tenantId: string;
  actorId: string;
  /** Current driver membership/session/contact binding, not a leader's phoned YES. */
  mayAcceptOwnInsertion: boolean;
  receiptAt: string;
}

export interface ActionablePrompt {
  tenantId: string;
  actorId: string;
  promptId: string;
  kind: "insertion" | "other-yes";
  offerId: string | null;
  offerVersion: number;
  inputVersion: number;
  progressVersion: number;
}

export type AcceptanceResult = CommandResult | {
  commandId: string;
  code: "needs_disambiguation";
  requestId: null;
  visible: { driverText: "choose offer" };
};

export interface AcceptanceReceipt {
  digest: string;
  result: AcceptanceResult;
}

/** PROVISIONAL integration contract, not an installed PostgreSQL adapter.
 * Transaction owner locks occurrence, request, offers and sorted driver/vehicle
 * resources before returning current facts. It must refresh sender authority,
 * prompt/contact revisions and independently validated remaining-route facts
 * under those locks; unknown/stale facts must never become an allow verdict.
 * All actionable YES contexts (including weekly prompts) participate in ambiguity.
 */
export interface AcceptanceTransaction {
  lockCurrent(source: AcceptanceSource, offerId: string): Promise<{
    tenantId: string;
    occurrenceRevision?: number;
    tenantVersion?: number;
    sender: CurrentSender | null;
    prompts: readonly ActionablePrompt[];
    state: InsertionState;
  }>;
  readReceipt(tenantId: string, actorId: string, commandId: string): Promise<AcceptanceReceipt | null>;
  /** PostgreSQL clock_timestamp(), never request time or transaction-start now(). */
  wallClock(): Promise<string>;
  /** Atomic commitment/resource/grant/audit/outbox + scoped receipt write.
   * Enforce one winning request-leg and competing last-seat resource constraints.
   * No provider calls. Callers must roll back every staged effect on a thrown error.
   */
  stage(tenantId: string, actorId: string, state: InsertionState,
    commandId: string, receipt: AcceptanceReceipt): Promise<void>;
  /** Receipt-only write after confirmed success rollback; never restore a plan,
   * commitment, resource, grant or notice from the aborted snapshot.
   */
  writeRefusal(tenantId: string, actorId: string, commandId: string, receipt: AcceptanceReceipt): Promise<void>;
}

export interface AcceptanceStore {
  /** Commit only after callback returns; any error must roll back, not be swallowed.
   * Serialize absent receipt/request-leg races as well as existing rows. Reject
   * with the callback's error only after confirmed rollback; an uncertain rollback
   * must surface a different infrastructure error, never a definite refusal.
   */
  transaction<T>(work: (tx: AcceptanceTransaction) => Promise<T>): Promise<T>;
}

function neutral(commandId: string, code: CommandResult["code"]): CommandResult {
  return { commandId, code, requestId: null, visible: { driverText: "offer changed" } };
}
export function canonicalLateId(value: string): string {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value) ? value.toLowerCase() : value;
}

/** Include exact prompt and all optimistic versions. No caller-supplied digest. */
export function acceptanceDigest(sender: Pick<CurrentSender, "tenantId" | "actorId">,
  input: AcceptInsertionInput): string {
  return createHash("sha256").update(JSON.stringify([
    "insertion-yes-v1", canonicalLateId(sender.tenantId), canonicalLateId(sender.actorId), canonicalLateId(input.offerId),
    input.promptId === undefined ? null : canonicalLateId(input.promptId), input.expectedOfferVersion, input.expectedInputVersion,
    input.expectedProgressVersion,
    input.expectedOccurrenceRevision ?? null, input.expectedTenantVersion ?? null,
  ])).digest("hex");
}

function checkedClock(now: string, cutoff: string): "time_unverified" | "cutoff_closed" | null {
  const instant = databaseTimestampMicros(now);
  const deadline = databaseTimestampMicros(cutoff);
  if (instant === null || deadline === null) return "time_unverified";
  return instant >= deadline ? "cutoff_closed" : null;
}

class AcceptanceRollback extends Error {
  readonly result: CommandResult;
  readonly tenantId: string;
  readonly actorId: string;
  readonly digest: string;
  constructor(result: CommandResult, sender: CurrentSender, digest: string) {
    super(result.code); this.result = result;
    this.tenantId = sender.tenantId; this.actorId = sender.actorId; this.digest = digest;
  }
}

/** Bridge the canonical decimal producer revision to the legacy numeric reducer.
 * No leading zeros, fractional values, signs or unsafe integer rounding.
 */
export function insertionVersion(value: unknown): number | null {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value)) return null;
  const revision = Number(value);
  return Number.isSafeInteger(revision) ? revision : null;
}

/** Trusted ingress -> current addressed context -> pure policy -> atomic effects.
 * A typed transactional seam allows construction before foundation/WP06 wiring;
 * tests against a fake store do not establish SQL isolation or current-auth proof.
 */
export async function acceptInsertion(store: AcceptanceStore, source: AcceptanceSource,
  submitted: AcceptInsertionInput): Promise<AcceptanceResult> {
  const input = Object.freeze({ ...submitted, commandId: canonicalLateId(submitted.commandId), offerId: canonicalLateId(submitted.offerId),
    ...(submitted.promptId === undefined ? {} : { promptId: canonicalLateId(submitted.promptId) }) });
  const trustedSource = Object.freeze({ ...source, key: canonicalLateId(source.key) });
  if (!input.commandId || !input.offerId ||
    (input.expectedOccurrenceRevision !== undefined && (!Number.isSafeInteger(input.expectedOccurrenceRevision) || input.expectedOccurrenceRevision < 1)) ||
    (input.expectedTenantVersion !== undefined && (!Number.isSafeInteger(input.expectedTenantVersion) || input.expectedTenantVersion < 0)) ||
    ![input.expectedOfferVersion, input.expectedInputVersion, input.expectedProgressVersion]
      .every((value) => Number.isSafeInteger(value) && value >= 0)) {
    return neutral(input.commandId, "version_conflict");
  }
  // A session key without its live callback is not authority and must not commit.
  if (trustedSource.kind === "session" && typeof trustedSource.current !== "function") {
    return neutral(input.commandId, "forbidden");
  }
  try {
    return await store.transaction(async (tx) => {
      const current = await tx.lockCurrent(trustedSource, input.offerId);
      const sender = current.sender;
      // Reauthorization precedes replay: revoked/foreign senders see no saved result.
      if (!sender?.mayAcceptOwnInsertion || sender.tenantId !== current.tenantId ||
        databaseTimestampMicros(sender.receiptAt) === null) {
        return neutral(input.commandId, "forbidden");
      }
      const digest = acceptanceDigest(sender, input);
      const prior = await tx.readReceipt(sender.tenantId, sender.actorId, input.commandId);
      if (prior) {
        return prior.digest === digest ? prior.result : neutral(input.commandId, "idempotency_conflict");
      }
      if (input.expectedOccurrenceRevision !== undefined && input.expectedOccurrenceRevision !== current.occurrenceRevision) {
        const result = neutral(input.commandId, "version_conflict");
        await tx.writeRefusal(sender.tenantId, sender.actorId, input.commandId, { digest, result });
        return result;
      }
      const ownedOffer = current.state.offers.find((offer) => offer.offerId === input.offerId);
      if (!ownedOffer || ownedOffer.driverId !== sender.actorId) {
        return neutral(input.commandId, "offer_no_longer_available");
      }
      // Another valid YES may advance input/tenant versions and close sibling
      // prompts while this exact addressed reply waits. Report only covered;
      // do not pretend the losing command accepted or disclose the winner.
      const addressedOffer = input.promptId === ownedOffer.promptId ||
        (trustedSource.kind === "session" && input.promptId === undefined);
      if (addressedOffer && input.expectedOfferVersion === ownedOffer.version &&
        current.state.commitments.some((c) => c.requestId === ownedOffer.requestId)) {
        const result: CommandResult = { commandId: input.commandId, code: "already_covered",
          requestId: ownedOffer.requestId, visible: { driverText: "covered" } };
        await tx.writeRefusal(sender.tenantId, sender.actorId, input.commandId, { digest, result });
        return result;
      }
      if (input.expectedTenantVersion !== undefined && input.expectedTenantVersion !== current.tenantVersion) {
        const result = neutral(input.commandId, "version_conflict");
        await tx.writeRefusal(sender.tenantId, sender.actorId, input.commandId, { digest, result });
        return result;
      }
      const refuse = async (result: AcceptanceResult): Promise<AcceptanceResult> => {
        await tx.writeRefusal(sender.tenantId, sender.actorId, input.commandId, { digest, result });
        return result;
      };
      const prompts = current.prompts.filter((prompt) =>
        prompt.tenantId === sender.tenantId && prompt.actorId === sender.actorId);
      // Bare YES is resolved only when there is exactly one actionable context.
      const matches = input.promptId ? prompts.filter((p) => p.promptId === input.promptId) : prompts;
      if (!input.promptId && matches.length > 1) {
        return refuse({ commandId: input.commandId, code: "needs_disambiguation", requestId: null,
          visible: { driverText: "choose offer" } });
      }
      const prompt = matches.length === 1 ? matches[0] : undefined;
      if (!prompt || prompt.kind !== "insertion" || prompt.offerId !== input.offerId) {
        return refuse(neutral(input.commandId, "offer_no_longer_available"));
      }
      if (prompt.offerVersion !== input.expectedOfferVersion ||
        prompt.inputVersion !== input.expectedInputVersion ||
        prompt.progressVersion !== input.expectedProgressVersion) {
        return refuse(neutral(input.commandId, "version_conflict"));
      }
      const command: YesCommand = { ...input, actorId: sender.actorId, promptId: prompt.promptId,
        payloadDigest: digest, receiptAt: sender.receiptAt };
      // Pure receipts are command-only; the adapter receipt is tenant/actor-scoped.
      // Never replay a different actor's command through a shared snapshot map.
      const state = { ...current.state, now: await tx.wallClock(), receipts: {} };
      const next = settleYes(state, [command]);
      const result = next.receipts[input.commandId]!.result;
      // A refused YES records its outcome without writing offer or assignment state.
      if (result.code !== "committed") return refuse(result);
      // Keep other actors' receipts outside the pure command calculation.
      next.receipts = { ...current.state.receipts };
      await tx.stage(sender.tenantId, sender.actorId, next, input.commandId, { digest, result });
      const finalNow = await tx.wallClock();
      const failedClock = checkedClock(finalNow, next.lateClose) ?? returnAcceptanceFailure({ ...next, now: finalNow });
      if (failedClock) {
        // Roll back commitment AND notice AND success receipt if the lock/stage
        // interval crossed the deadline. Never return success for staged work.
        throw new AcceptanceRollback({ commandId: input.commandId, code: failedClock,
          requestId: null, visible: { driverText: failedClock === "cutoff_closed" ? "expired" : failedClock === "time_unverified" ? "unverified" : "offer changed" } }, sender, digest);
      }
      return result;
    });
  } catch (error) {
    if (error instanceof AcceptanceRollback) {
      // The first transaction confirmed rollback. Serialize a receipt-only command
      // finalization using fresh authority; expected offer revisions may now differ
      // but must not change the definite outcome of the original attempt.
      return store.transaction(async (tx) => {
        const current = await tx.lockCurrent(trustedSource, input.offerId);
        const sender = current.sender;
        if (!sender?.mayAcceptOwnInsertion || current.tenantId !== error.tenantId ||
          sender.tenantId !== error.tenantId || sender.actorId !== error.actorId ||
          databaseTimestampMicros(sender.receiptAt) === null) {
          return neutral(input.commandId, "forbidden");
        }
        const prior = await tx.readReceipt(error.tenantId, error.actorId, input.commandId);
        if (prior) return prior.digest === error.digest ? prior.result : neutral(input.commandId, "idempotency_conflict");
        await tx.writeRefusal(error.tenantId, error.actorId, input.commandId, { digest: error.digest, result: error.result });
        return error.result;
      });
    }
    throw error;
  }
}
