/** Server-only Sunday orchestration. Concrete SQL/authority/facts bindings are still
 * PROVISIONAL: all readers receive the SAME scoped transaction; no provider API is
 * exposed here. Preparation holds current canonical authority and occurrence/
 * input guards in READ COMMITTED, copies facts, then solves after release;
 * publication needs CURRENT reads after lock waits, PostgreSQL overlap/uniqueness
 * constraints and rollback on EVERY thrown error, including the
 * final clock check. In-memory tests establish orchestration, not those SQL claims. */
import { databaseTimestampMicros } from "../../../shared/src/database-clock.ts";
import { canonicalDigest } from "../../../shared/src/digest.ts";
import { createHash } from "node:crypto";
import { buildSundayMatchInput, type ConfirmedDemandSnapshot, type YesSupplySnapshot, type SundayContextSnapshot, type SundayMatchScope } from "../../../matching/src/sunday-input.ts";
import { buildCandidate, routeInput } from "../../../matching/src/candidates.ts";
import { routeSegments } from "../../../policy/src/route.ts";
import { compatible, solve } from "../../../matching/src/solve.ts";
import { objectiveVector } from "../../../matching/src/objective.ts";
import type { MatchInput, MatchResult, RouteCandidate } from "../../../matching/src/types.ts";

export interface Revisions {
  tenant: string; // tenant_stream; distinct from occurrence input_version.
  input: string;
  progress: string;
  policy: string;
  config: string;
  occurrence: string;
  plan: string; // Current plan revision; successful publication advances it atomically.
}
export interface SundayKey { tenantId: string; occurrenceId: string }
export type PublicationMode = "weekly_automatic" | "leader_event";
export interface PublicationCommand extends SundayKey {
  actorId: string; // Derived by authenticated server adapter, never request payload.
  commandId: string;
  proposalId: string;
  expected: Revisions;
  mode?: PublicationMode;
}
export interface ResourceWindow {
  offerId: string;
  driverCommitmentId: string;
  vehicleCommitmentId: string;
  from: string;
  to: string; // [from,to), including approach/return/buffers from current facts.
}
export interface SundayState {
  scope: SundayMatchScope;
  revisions: Revisions;
  automaticPublishBefore: string; // Stored T-150 instant, not a caller-selected bypass.
  planningAllowed: boolean; // Current pause/settings/phase/policy bounds.
  mode?: PublicationMode;
  eventPublishBefore?: string; // Explicit D31 previewed one_off deadline; no Sunday fallback.
  occurrenceDate?: string; // SQL-owned occurrence date, never a submitted date.
}
export interface StoredProposal extends SundayKey {
  proposalId: string;
  revisions: Revisions;
  seed: number;
  result: MatchResult;
  mode?: PublicationMode;
}
export interface PublishedRouteDetail {
  offerId: string;
  stops: readonly { placeId: string; revision: number; offsetMinutes: number }[];
  occupants: readonly { segment: number; personId: string; role: "rider" | "ride_along" }[];
  legs: readonly { requestId: string; direction: "outbound" | "return"; personIds: readonly string[] }[];
}
export interface PlanWrite extends SundayKey {
  commandId: string;
  actorId: string;
  proposalId: string;
  revisions: Revisions;
  seed: number;
  result: MatchResult;
  routes: readonly RouteCandidate[];
  resources: readonly { kind: "driver" | "vehicle"; id: string; commitmentId: string; from: string; to: string }[];
  routeDetails: readonly PublishedRouteDetail[];
  mode?: PublicationMode;
}
export type PublicationResult =
  | { family: "committed" | "already_applied"; planId: string }
  | { family: "forbidden" | "version_conflict" | "idempotency_conflict" | "cutoff_closed" | "time_unverified" | "pairing_unavailable" | "temporarily_unavailable" };
export interface PublicationReceipt { digest: string; planId: string }

/** D33 boundary; exact recipient/contact/locale/consent comes from current facts.
 * This tuple is an intent, never an assertion of send/delivery/acknowledgement. */
export interface PublicationNotice extends SundayKey {
  recipientAudience: "driver" | "requester" | "companionship";
  /** Exact recipient-scoped subjects, stored separately from assignment linkage. */
  aboutPersonIds: readonly string[];
  displayedSubjectIds: readonly string[];
  assignmentId?: string;
  assignmentIds?: readonly string[];
  occurrenceRevision: string;
  planRevision: string;
  recipientPersonId: string;
  contactRevision: string;
  template: string;
  templateVersion: string;
  params: Readonly<Record<string, string>>; // Approved first names/times/link, no private location/contact values.
  logicalKey: string;
  purpose: "assignment" | "changed_assignment" | "cancellation";
  /** Factual classifier output; not send authority or independent persisted witness. */
  changeClass?: "changed_pickup" | "other_plan_change";
  expiresAt: string | null; // Assignment/cancellation intents do not expire.
  locale: "en" | "es" | "pt-BR";
  consentRevision: string;
  recipientAuthorityRevision: string;
}

/** Stored integer boundary agreed with demand/supply; never coerce unknowns. */
export function canonicalInputVersion(value: unknown): string | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? String(value) : null;
}

export interface SundayRepository<Tx> {
  transaction<T>(work: (tx: Tx) => Promise<T>, mode?: "snapshot" | "publication" | "preparation"): Promise<T>;
  // Purpose-specific current matching/publication scope from authenticated server
  // principal. Member self/household facts alone do not confer this authority.
  authorized(tx: Tx, key: SundayKey, actorId: string, purpose: "prepare" | "publish", mode?: PublicationMode): Promise<boolean>;
  readState(tx: Tx, key: SundayKey): Promise<SundayState>;
  readDemand(tx: Tx, scope: SundayMatchScope): Promise<ConfirmedDemandSnapshot | null>;
  readSupply(tx: Tx, scope: SundayMatchScope): Promise<YesSupplySnapshot | null>;
  readContext(tx: Tx, scope: SundayMatchScope): Promise<SundayContextSnapshot>;
  saveProposal(tx: Tx, proposal: StoredProposal): Promise<void>; // Unique immutable ID; never upsert altered bytes.
  // Stored server-owned JSON, never a browser-provided matcher result.
  readProposal(tx: Tx, key: SundayKey, proposalId: string): Promise<StoredProposal | null>;
  /** A positive result only refuses a current, prepared event whose stored deadline has passed. */
  eventCutoffClosed?(tx: Tx, proposal: StoredProposal): Promise<boolean>;
  lockOccurrence(tx: Tx, key: SundayKey): Promise<void>;
  // Include absent-row/advisory guards and inputs affecting eligibility/consent.
  lockInputs(tx: Tx, key: SundayKey): Promise<void>;
  lockResources(tx: Tx, resources: readonly { kind: "driver" | "vehicle"; id: string }[]): Promise<void>;
  databaseNow(tx: Tx): Promise<string | null>; // clock_timestamp(), after locks.
  readResourceWindows(tx: Tx, scope: SundayMatchScope, offerIds: readonly string[]): Promise<readonly ResourceWindow[]>;
  readReceipt(tx: Tx, command: PublicationCommand): Promise<PublicationReceipt | null>;
  // ONE transaction writes plan/stops/occupants, adopts/extends the existing
  // supply_offer_leg driver/vehicle commitments (never overlapping duplicates), supersessions,
  // grant changes, redacted audit, outbox intents and receipt. No SMS send.
  writePublication(tx: Tx, plan: PlanWrite, digest: string): Promise<{ planId: string }>;
}

function sameRevision(a: Revisions, b: Revisions): boolean {
  if (!/^(0|[1-9][0-9]*)$/.test(a.input) || !Number.isSafeInteger(Number(a.input))) return false;
  return (["tenant", "input", "progress", "policy", "config", "occurrence", "plan"] as const)
    .every((k) => typeof a[k] === "string" && a[k].trim() !== "" && a[k] === b[k]);
}
function sameKey(a: SundayKey, b: SundayKey): boolean {
  return a.tenantId === b.tenantId && a.occurrenceId === b.occurrenceId;
}
export function assertCurrentProposalState(proposal: StoredProposal, state: SundayState): void {
  if (!state.planningAllowed || !sameKey(proposal, state.scope)
    || (state.mode ?? "weekly_automatic") !== (proposal.mode ?? "weekly_automatic")
    || !sameRevision(state.revisions, proposal.revisions)) throw new PublicationVersionConflict();
}
async function readInput<Tx>(repo: SundayRepository<Tx>, tx: Tx, state: SundayState): Promise<MatchInput | null> {
  // Sequential calls support drivers which disallow concurrent queries on one Tx.
  const demand = await repo.readDemand(tx, state.scope);
  const supply = await repo.readSupply(tx, state.scope);
  const context = await repo.readContext(tx, state.scope);
  if (!demand || !supply) return null;
  if (state.occurrenceDate !== undefined && context.values.occurrenceDate !== state.occurrenceDate) return null;
  if (state.scope.inputVersion !== state.revisions.input) return null;
  const built = buildSundayMatchInput(state.scope, demand, supply, context);
  if(!built.ok)return null;
  // Copy mutable source DTOs while the coherent-read guards are held. The
  // recorded matrix's closed cell map is immutable; bind its method now so a
  // caller cannot replace lookup after transaction release and before solve.
  const {matrix,now,...facts}=built.input;
  const captured=structuredClone(facts);
  return {...captured,matrix:Object.freeze({provider:matrix.provider,profile:matrix.profile,transient:matrix.transient,lookup:matrix.lookup.bind(matrix)}),...(now?{now}:{})};
}

export async function prepareSundayPlan<Tx>(repo: SundayRepository<Tx>, key: SundayKey, actorId: string, proposalId: string, mode: PublicationMode = "weekly_automatic"): Promise<StoredProposal | null> {
  const snapshot = await repo.transaction(async (tx) => {
    if (!await repo.authorized(tx, key, actorId, "prepare", mode)) return null;
    await repo.lockOccurrence(tx,key);
    if (!await repo.authorized(tx,key,actorId,"prepare",mode))return null;
    await repo.lockInputs(tx,key);
    const state = await repo.readState(tx, key);
    if (!sameKey(key, state.scope) || !state.planningAllowed || (state.mode ?? "weekly_automatic") !== mode) return null;
    const input = await readInput(repo, tx, state);
    const after = await repo.readState(tx, key);
    if (!input || !sameKey(key, after.scope) || !sameRevision(state.revisions, after.revisions)) return null;
    return { state, input };
  }, "preparation");
  if (!snapshot) return null;
  // Maps and model calls must already have produced the recorded matrix. Solver
  // computation runs with no database transaction/locks held.
  const result = solve(snapshot.input);
  const proposal: StoredProposal = { ...key, proposalId, revisions: snapshot.state.revisions, seed: snapshot.input.seed, result, mode };
  await repo.transaction(async (tx) => {
    if (!await repo.authorized(tx, key, actorId, "prepare", mode)) throw new PublicationAbort({ family: "forbidden" });
    await repo.saveProposal(tx, proposal);
  });
  return proposal;
}

class PublicationAbort extends Error {
  constructor(readonly result: PublicationResult) { super(result.family); }
}
/** SQL adapter may map ONLY its known overlap/uniqueness conflict to this type.
 * Never include the other tenant's resource reservation in returned output. */
export class PublicationResourceConflict extends Error {}
export class PublicationVersionConflict extends Error {}
export class PublicationUnavailable extends Error {}

function validateSelection(input: MatchInput, result: MatchResult): RouteCandidate[] | null {
  if (result.inputVersion !== input.inputVersion) return null;
  const offers = new Map(input.offers.map((o) => [o.offerId, o]));
  const legs = new Map(input.legs.map((l) => [l.legId, l]));
  const routes = new Map<string, RouteCandidate>();
  for (const assignment of result.assignments) {
    const offer = offers.get(assignment.offerId);
    if (!offer || routes.has(offer.offerId) || assignment.legIds.length === 0) return null;
    const ordered = assignment.legIds.map((id) => legs.get(id));
    if (ordered.some((l) => !l || l.place === null) || new Set(assignment.legIds).size !== ordered.length) return null;
    const route = buildCandidate(input, offer, ordered as NonNullable<typeof ordered[number]>[]);
    if (route.status !== "feasible" || assignment.driverId !== route.driverId
      || assignment.candidateId !== route.candidateId || assignment.addedMinutes !== route.addedMinutes
      || assignment.stops !== route.legIds.length || assignment.timingQuality !== route.timingQuality
      || JSON.stringify(assignment.stopOffsets) !== JSON.stringify(route.stopOffsets)) return null;
    routes.set(offer.offerId, route);
  }
  if (!compatible(routes, offers, input.legs)) return null;
  const covered = [...routes.values()].flatMap((r) => [...r.legIds]).sort();
  const unmet = input.legs.filter((l) => !covered.includes(l.legId)).map((l) => l.legId).sort();
  if (JSON.stringify(covered) !== JSON.stringify([...result.coveredLegIds].sort())
    || JSON.stringify(unmet) !== JSON.stringify(result.unmet.map((l) => l.legId).sort())
    || JSON.stringify(objectiveVector([...routes.values()], input, offers)) !== JSON.stringify(result.objective)) return null;
  const expectedRequests = [...new Set(input.legs.map((l) => l.requestId))].sort().map((requestId) => {
    const required = input.legs.filter((l) => l.requestId === requestId);
    const count = required.filter((l) => covered.includes(l.legId)).length;
    return { requestId, status: count === required.length ? "complete" : count === 0 ? "uncovered" : "partial" };
  });
  if (canonicalDigest(expectedRequests) !== canonicalDigest(result.requests)) return null;
  return [...routes.values()];
}

async function checkClock<Tx>(repo: SundayRepository<Tx>, tx: Tx, state: SundayState): Promise<void> {
  const now = await repo.databaseNow(tx);
  const instant = databaseTimestampMicros(now);
  const cutoffValue = state.mode === "leader_event" ? state.eventPublishBefore : state.automaticPublishBefore;
  const cutoff = databaseTimestampMicros(cutoffValue);
  if (instant === null || cutoff === null) throw new PublicationAbort({ family: "time_unverified" });
  if (instant >= cutoff) throw new PublicationAbort({ family: "cutoff_closed" });
}

export async function publishSundayPlan<Tx>(repo: SundayRepository<Tx>, submitted: PublicationCommand): Promise<PublicationResult> {
  // Snapshot every command field before the first await. The digest and all
  // subsequent authorization/locks/reads/writes must refer to the SAME command.
  const command: PublicationCommand = Object.freeze({
    tenantId: submitted.tenantId, occurrenceId: submitted.occurrenceId,
    actorId: submitted.actorId, commandId: submitted.commandId, proposalId: submitted.proposalId,
    expected: Object.freeze({ ...submitted.expected }),
    mode: submitted.mode ?? "weekly_automatic",
  });
  // Fixed operation namespace + immutable scope + fixed revision order. Receipt
  // PK is tenant/actor/command, so occurrence must ALSO be in the payload digest.
  const digest = createHash("sha256").update(JSON.stringify([
    command.mode === "leader_event" ? "dispatch.publishEventPlan.v1" : "dispatch.publishSundayPlan.v1", command.tenantId, command.occurrenceId, command.actorId,
    command.proposalId, command.expected.tenant, command.expected.input, command.expected.progress,
    command.expected.policy, command.expected.config, command.expected.occurrence, command.expected.plan,
  ])).digest("hex");
  try {
    return await repo.transaction(async (tx) => {
      if (!await repo.authorized(tx, command, command.actorId, "publish", command.mode)) return { family: "forbidden" };
      await repo.lockOccurrence(tx, command);
      // Re-evaluate current authorization after waiting on occurrence lock.
      if (!await repo.authorized(tx, command, command.actorId, "publish", command.mode)) return { family: "forbidden" };
      const receipt = await repo.readReceipt(tx, command);
      if (receipt) return receipt.digest !== digest ? { family: "idempotency_conflict" }
        : receipt.planId ? { family: "already_applied", planId: receipt.planId } : { family: "temporarily_unavailable" };
      await repo.lockInputs(tx, command);
      const proposal = await repo.readProposal(tx, command, command.proposalId);
      if (!proposal || !sameKey(command, proposal) || !sameRevision(command.expected, proposal.revisions) || (proposal.mode ?? "weekly_automatic") !== command.mode) return { family: "version_conflict" };
      if (command.mode === "leader_event" && await repo.eventCutoffClosed?.(tx, proposal)) return { family: "cutoff_closed" };
      const state = await repo.readState(tx, command);
      if (!sameKey(command, state.scope) || !sameRevision(proposal.revisions, state.revisions) || (state.mode ?? "weekly_automatic") !== command.mode) return { family: "version_conflict" };
      if (!state.planningAllowed) return { family: "temporarily_unavailable" };
      let input = await readInput(repo, tx, state);
      if (!input) return { family: "temporarily_unavailable" };
      const resourceKeys = new Map<string, { kind: "driver" | "vehicle"; id: string }>();
      for (const a of proposal.result.assignments) {
        const offer = input.offers.find((o) => o.offerId === a.offerId);
        if (!offer) return { family: "pairing_unavailable" };
        for (const resource of [{ kind: "driver" as const, id: offer.driver.id }, { kind: "vehicle" as const, id: offer.vehicle.vehicleId }]) {
          resourceKeys.set(`${resource.kind}:${resource.id}`, resource);
        }
      }
      await repo.lockResources(tx, [...resourceKeys].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, v]) => v));
      const lockedState = await repo.readState(tx, command);
      if (!sameKey(command, lockedState.scope) || !sameRevision(state.revisions, lockedState.revisions) || (lockedState.mode ?? "weekly_automatic") !== command.mode) return { family: "version_conflict" };
      if (!lockedState.planningAllowed || !await repo.authorized(tx, command, command.actorId, "publish", command.mode)) return { family: "forbidden" };
      // Resource lock waits can be long. Re-read ALL producer facts/consent/policy
      // after them, even when a broken upstream failed to bump its revision.
      input = await readInput(repo, tx, lockedState);
      if (!input) return { family: "temporarily_unavailable" };
      if (proposal.seed !== input.seed) return { family: "version_conflict" };
      for (const a of proposal.result.assignments) {
        const offer = input.offers.find((o) => o.offerId === a.offerId);
        if (!offer || !resourceKeys.has(`driver:${offer.driver.id}`) || !resourceKeys.has(`vehicle:${offer.vehicle.vehicleId}`)) return { family: "pairing_unavailable" };
      }
      await checkClock(repo, tx, lockedState);
      // No memo shared with pre-lock preparation: buildSundayMatchInput produced
      // a fresh MatchInput; the independent segment validator runs on current facts.
      const routes = validateSelection(input, proposal.result);
      if (!routes) return { family: "pairing_unavailable" };
      const windows = await repo.readResourceWindows(tx, state.scope, routes.map((r) => r.offerId));
      const resources: PlanWrite["resources"][number][] = [];
      for (const route of routes) {
        const offer = input.offers.find((o) => o.offerId === route.offerId)!;
        const matches = windows.filter((w) => w.offerId === route.offerId);
        if (matches.length !== 1) return { family: "temporarily_unavailable" };
        const window = matches[0]!;
        if (!window.driverCommitmentId || !window.vehicleCommitmentId) return { family: "temporarily_unavailable" };
        if (!Number.isFinite(Date.parse(window.from)) || !Number.isFinite(Date.parse(window.to)) || Date.parse(window.from) >= Date.parse(window.to)) return { family: "time_unverified" };
        resources.push({ kind: "driver", id: offer.driver.id, commitmentId: window.driverCommitmentId, from: window.from, to: window.to }, { kind: "vehicle", id: offer.vehicle.vehicleId, commitmentId: window.vehicleCommitmentId, from: window.from, to: window.to });
      }
      const finalState = await repo.readState(tx, command);
      if (!sameKey(command, finalState.scope) || !sameRevision(state.revisions, finalState.revisions) || (finalState.mode ?? "weekly_automatic") !== command.mode) return { family: "version_conflict" };
      if (!finalState.planningAllowed || !await repo.authorized(tx, command, command.actorId, "publish", command.mode)) return { family: "forbidden" };
      const validatedInput = input;
      const routeDetails = routes.map((route): PublishedRouteDetail => {
        const offer = validatedInput.offers.find((o) => o.offerId === route.offerId)!;
        const legs = route.legIds.map((id) => validatedInput.legs.find((l) => l.legId === id)!);
        const manifest = routeInput(offer, legs);
        const places = [...legs.map((l) => l.place!), offer.direction === "outbound" ? validatedInput.venue : offer.origin as MatchInput["venue"]];
        return { offerId: offer.offerId,
          stops: places.map((p, i) => ({ ...p, offsetMinutes: i < legs.length ? route.stopOffsets[i]! : route.totalMinutes! })),
          occupants: routeSegments(manifest).flatMap((s, i) => s.aboard.map((id) => ({ segment: i, personId: id, role: manifest.occupants[id]!.role }))),
          legs: legs.map((l) => ({ requestId: l.requestId, direction: l.direction, personIds: l.members.map((p) => p.id) })) };
      });
      const written = await repo.writePublication(tx, { tenantId: command.tenantId, occurrenceId: command.occurrenceId, actorId: command.actorId, commandId: command.commandId, proposalId: proposal.proposalId, revisions: state.revisions, seed: proposal.seed, result: proposal.result, routes, resources, routeDetails, mode: command.mode }, digest);
      // Throw, rather than returning a refusal, so ALL writes above roll back.
      await checkClock(repo, tx, finalState);
      return { family: "committed", planId: written.planId };
    }, "publication");
  } catch (error) {
    if (error instanceof PublicationAbort) return error.result;
    if (error instanceof PublicationResourceConflict) return { family: "pairing_unavailable" };
    if (error instanceof PublicationVersionConflict) return { family: "version_conflict" };
    if (error instanceof PublicationUnavailable) return { family: "temporarily_unavailable" };
    throw error;
  }
}
