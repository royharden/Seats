/** Concrete PostgreSQL publication storage. D29 purpose, D31 control/context,
 * D30/D31 readers and D33 current-recipient effects remain explicit integrations;
 * there is no default authority, policy, recipient, event deadline or timing.
 * Requires the integration step to promote the owned proposed SQL before real execution. */
import { randomUUID } from "node:crypto";
import type { SundayContextSnapshot, SundayMatchScope } from "../../../matching/src/sunday-input.ts";
import type { HeldPublicationSupplyAccess, HeldPublicationSupplyReader, HeldPreparationSupplyReader, SundayProducerReaders } from "./producer-bindings.ts";
import { bindSundayProducers } from "./producer-bindings.ts";
import type { ReadAssignmentTiming } from "./assignment-timing.ts";
import { persistPublicationAssignmentTiming } from "./publication-timing-writer.ts";
import { assertCurrentProposalState, canonicalInputVersion, PublicationResourceConflict, PublicationUnavailable, PublicationVersionConflict,
  type PlanWrite, type PublicationMode, type PublicationNotice, type Revisions, type StoredProposal,
  type SundayKey, type SundayRepository, type SundayState } from "./sunday-publication.ts";

export interface PublicationTx {
  query<T extends Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]>;
}
export interface PublicationClient {
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  release(error?: Error | boolean): void;
}
/** Transaction outcome is unconfirmed; retain an infrastructure failure. */
export class PublicationTransactionUncertainError extends Error {
  constructor() { super("Publication transaction outcome was not confirmed"); this.name = "PublicationTransactionUncertainError"; }
}
export interface PublicationPool { connect(): Promise<PublicationClient> }
export interface PurposeGrant extends SundayKey {
  actorId: string;
  purpose: "prepare" | "publish";
  mode: PublicationMode;
  authorityRevision: string;
}
export interface PublicationControl {
  policyRevision: string;
  configRevision: string;
  mode: PublicationMode;
  // D31 stored/previewed deadline: weekly T-150 OR explicit one_off publication.
  publishBefore: string;
  planningAllowed: boolean;
}
export interface PersistedAssignment {
  assignmentId: string; routeId: string; requestId: string;
  direction: "outbound" | "return"; driverId: string; personIds: readonly string[];
}
export interface DisclosureGrant {
  assignmentId: string; subjectPersonId: string; driverPersonId: string;
  contactRevision: string; authorityRevision: string; expiresAt: string;
}
export interface RecipientEffects {
  grants: readonly DisclosureGrant[];
  notices: readonly (PublicationNotice & { recipientKind: "member" | "companionship" })[];
}
export interface PublicationSqlDependencies {
  /** Request-bound source controls must remain valid across solve and insertion. */
  recheckProposalSource?: true;
  pool: PublicationPool;
  /** Explicit real same-Tx canonical normalizer, never an ETA/policy fallback. */
  assignmentTiming: ReadAssignmentTiming;
  candidateFingerprint: string; // Server build identity, never browser input.
  // Real server principal/worker purpose adapter; member facts do not qualify.
  currentPurpose(tx: PublicationTx, key: SundayKey, actorId: string, purpose: "prepare" | "publish", mode: PublicationMode): Promise<PurposeGrant | null>;
  controls(tx: PublicationTx, key: SundayKey): Promise<PublicationControl | null>;
  readers: SundayProducerReaders<PublicationTx>;
  // Explicit integration ports, absent => unavailable. ROOT must supply a real
  // canonical authority-mutex adapter (BEFORE currentPurpose/row locks). Its
  // returned grant must agree with currentPurpose, not a browser DTO/allow flag.
  // No advisory namespace or all-writer agreement is invented by this bridge.
  lockPublicationAuthority?(tx: PublicationTx, key: SundayKey, actorId: string,
    mode: PublicationMode): Promise<PurposeGrant | null>;
  heldSupply?: HeldPublicationSupplyReader<PublicationTx>;
  /** Explicit prepare entry under current auth+occurrence/input locks. No RR fallback. */
  preparationSupply?: HeldPreparationSupplyReader<PublicationTx>;
  lockPreparationAuthority?(tx: PublicationTx,key:SundayKey,actorId:string,mode:PublicationMode):Promise<PurposeGrant|null>;
  context(tx: PublicationTx, scope: SundayMatchScope): Promise<SundayContextSnapshot>;
  // Read current contact/consent/stewardship facts, no provider submission/writes.
  recipientEffects(tx: PublicationTx, plan: PlanWrite, planId: string, planRevision: string, assignments: readonly PersistedAssignment[]): Promise<RecipientEffects | null>;
  supersedeAssignmentNotices(tx: PublicationTx, tenantId: string, input: { assignmentId: string; olderThanPlanRevision: string }): Promise<void>;
}
interface RuntimeTx {
  isolation: "snapshot" | "publication" | "preparation";
  grant: PurposeGrant | null;
  occurrenceLocked: boolean;
  inputsLocked: boolean;
  authority: PurposeGrant | null;
  generation: number;
  resourcesLocked: boolean;
  sources: Map<string, SourceOffer>;
}
interface SourceOffer extends Record<string, unknown> {
  matcher_offer_id: string; offer_id: string; leg: "outbound" | "return";
  driver_id: string; vehicle_id: string; driver_commitment_id: string; vehicle_commitment_id: string;
  from_time: string; to_time: string;
}
interface StateRow extends Record<string, unknown> {
  input_version: number; progress_version: number; revision: number;
  publication_revision: number; tenant_version: number; status: string; kind: "sunday" | "one_off"; occurrence_date: string;
}
const keyParams = (k: SundayKey) => [k.tenantId, k.occurrenceId];
const numeric = (s: string) => {
  if (!/^(0|[1-9][0-9]*)$/.test(s) || !Number.isSafeInteger(Number(s))) throw new PublicationVersionConflict();
  return Number(s);
};
function sqlError(error: unknown): { code?: string; constraint?: string } {
  return typeof error === "object" && error !== null ? error as { code?: string; constraint?: string } : {};
}
const resourceConstraints = new Set(["resource_commitment_no_overlap", "dispatch_one_active_request_leg", "dispatch_one_active_person_leg"]);

export function createSqlPublicationRepository(deps: PublicationSqlDependencies): SundayRepository<PublicationTx> {
  const runtime = new WeakMap<PublicationTx, RuntimeTx>();
  const bound = (tx: PublicationTx, key?: SundayKey): RuntimeTx => {
    const r = runtime.get(tx);
    if (!r || (key && (!r.grant || r.grant.tenantId !== key.tenantId || r.grant.occurrenceId !== key.occurrenceId))) throw new PublicationUnavailable();
    return r;
  };
  const assertGeneration = (tx: PublicationTx, r: RuntimeTx, generation: number, grant: PurposeGrant | null) => {
    if (runtime.get(tx) !== r || r.generation !== generation || r.grant !== grant) throw new PublicationUnavailable();
  };
  const readers = bindSundayProducers(deps.readers);
  const recheckProposalSource = deps.recheckProposalSource === true;
  const assignmentTiming = typeof deps.assignmentTiming === "function" ? deps.assignmentTiming.bind(deps) : null;
  const repo: SundayRepository<PublicationTx> = {
    async transaction(work, isolation = "publication") {
      // A same-command race across different occurrence locks loses at the real
      // command_receipt PK. Roll back then repeat ONCE to read the winner's receipt.
      for (let attempt = 0; ; attempt++) {
        const client = await deps.pool.connect();
        // Own the original connection methods before any adapter await. The
        // exposed Tx keeps one immutable query identity for the whole attempt.
        const clientQuery = client.query.bind(client);
        const clientRelease = client.release.bind(client);
        let discardConnection = false;
        let commitAttempted = false;
        const tx: PublicationTx = Object.freeze({ async query<T extends Record<string, unknown>>(sql: string, params: readonly unknown[] = []) {
          return (await clientQuery(sql, [...params])).rows as T[];
        } });
        runtime.set(tx, { isolation, grant: null, occurrenceLocked: false, inputsLocked: false, authority: null, generation: 0, resourcesLocked: false, sources: new Map() });
        try {
          await clientQuery(isolation === "snapshot" ? "BEGIN ISOLATION LEVEL REPEATABLE READ" : "BEGIN ISOLATION LEVEL READ COMMITTED");
          const value = await work(tx);
          commitAttempted = true;
          await clientQuery("COMMIT");
          return value;
        } catch (error) {
          try { await clientQuery("ROLLBACK"); } catch {
            discardConnection = true;
            throw new PublicationTransactionUncertainError();
          }
          // A successful cleanup cannot undo/prove absence of a COMMIT whose
          // response was lost. Never map or replay work after COMMIT submission.
          if (commitAttempted) {
            discardConnection = true;
            throw new PublicationTransactionUncertainError();
          }
          const e = sqlError(error);
          if (attempt === 0 && e.code === "23505" && e.constraint === "command_receipt_pkey") continue;
          if ((e.code === "23P01" || e.code === "23505") && resourceConstraints.has(e.constraint ?? "")) throw new PublicationResourceConflict();
          if (e.code === "40001" || e.code === "40P01") throw new PublicationUnavailable();
          throw error;
        } finally {
          runtime.delete(tx);
          if (discardConnection) clientRelease(true); else clientRelease();
        }
      }
    },
    async authorized(tx, key, actorId, purpose, mode = "weekly_automatic") {
      const r = bound(tx);
      const requested = Object.freeze({ tenantId: key.tenantId, occurrenceId: key.occurrenceId });
      const previous = r.grant;
      r.grant = null; r.authority = null; r.generation++;
      const generation = r.generation;
      // Every completion belongs to this attempt, including failed/denied
      // responses. An obsolete attempt must never overwrite a newer binding.
      const assertAttempt = () => assertGeneration(tx, r, generation, null);
      // Acquire the real canonical authority mutex before any purpose adapter
      // can acquire rows. Missing integration is unavailable, never implied held.
      let authority: PurposeGrant | null = null;
      if (purpose === "publish" || r.isolation==="preparation") {
        const lock=purpose==="publish"?deps.lockPublicationAuthority:deps.lockPreparationAuthority;
        if ((purpose==="publish"&&r.isolation!=="publication")||!lock) throw new PublicationUnavailable();
        authority = await lock(tx, requested, actorId, mode);
        assertAttempt();
        if (!authority || authority.tenantId !== requested.tenantId || authority.occurrenceId !== requested.occurrenceId
          || authority.actorId !== actorId || authority.purpose !== purpose || authority.mode !== mode
          || !authority.authorityRevision) throw new PublicationUnavailable();
        authority = Object.freeze({ ...authority });
      }
      const observed = await deps.currentPurpose(tx, requested, actorId, purpose, mode);
      assertAttempt();
      const grant = observed ? Object.freeze({ ...observed }) : null;
      if (!grant || grant.actorId !== actorId || grant.tenantId !== requested.tenantId || grant.occurrenceId !== requested.occurrenceId
        || grant.purpose !== purpose || grant.mode !== mode || !grant.authorityRevision) { r.grant = null; return false; }
      // The purpose adapter must have established context in THIS transaction.
      const rows = await tx.query<{ tenant_id: string; actor_id: string }>(
        "SELECT current_setting('seats.tenant_id', true) AS tenant_id, current_setting('seats.actor_id', true) AS actor_id");
      assertAttempt();
      if (rows[0]?.tenant_id !== requested.tenantId || rows[0]?.actor_id !== actorId) { r.grant = null; return false; }
      if (authority && authority.authorityRevision !== grant.authorityRevision) throw new PublicationUnavailable();
      if (!previous || previous.tenantId !== grant.tenantId || previous.occurrenceId !== grant.occurrenceId
        || previous.actorId !== grant.actorId || previous.purpose !== grant.purpose
        || previous.mode !== grant.mode || previous.authorityRevision !== grant.authorityRevision) {
        r.occurrenceLocked = false; r.inputsLocked = false; r.resourcesLocked = false; r.sources.clear();
      }
      r.grant = Object.freeze({ ...grant }); r.authority = authority; return true;
    },
    async readState(tx, key): Promise<SundayState> {
      bound(tx, key);
      const rows = await tx.query<StateRow>(`SELECT o.input_version, o.progress_version, o.revision, o.publication_revision,
        s.version AS tenant_version, o.status, o.kind, o.local_date::text AS occurrence_date FROM occurrence o JOIN tenant_stream s ON s.tenant_id=o.tenant_id
        WHERE o.tenant_id=$1::uuid AND o.occurrence_id=$2::uuid`, keyParams(key));
      const row = rows[0]; const control = await deps.controls(tx, key);
      if (!row || !control) throw new PublicationUnavailable();
      if ((row.kind !== "sunday" && row.kind !== "one_off") || (row.kind === "one_off") !== (control.mode === "leader_event")) throw new PublicationUnavailable();
      const input = canonicalInputVersion(row.input_version); const tenant = canonicalInputVersion(row.tenant_version);
      const progress = canonicalInputVersion(row.progress_version); const occurrence = canonicalInputVersion(row.revision);
      const plan = canonicalInputVersion(row.publication_revision);
      if ([input, tenant, progress, occurrence, plan].some((v) => v === null)) throw new PublicationVersionConflict();
      return { scope: { ...key, inputVersion: input! }, revisions: { input: input!, tenant: tenant!, progress: progress!, occurrence: occurrence!, plan: plan!, policy: control.policyRevision, config: control.configRevision },
        mode: control.mode, automaticPublishBefore: control.mode === "weekly_automatic" ? control.publishBefore : "",
        ...(control.mode === "leader_event" ? { eventPublishBefore: control.publishBefore } : {}),
        occurrenceDate: row.occurrence_date, planningAllowed: row.status === "scheduled" && control.planningAllowed };
    },
    async readDemand(tx, scope) { bound(tx, scope); return readers.readDemand(tx, scope); },
    async readSupply(tx, scope) {
      const r = bound(tx, scope);
      if (r.isolation === "snapshot") return readers.readSupply(tx, scope);
      const preparing=r.isolation==="preparation";
      const purpose=preparing?"prepare":"publish";
      const heldReader = preparing?deps.preparationSupply:deps.heldSupply;
      if (!heldReader || !r.occurrenceLocked || !r.inputsLocked || !r.authority || r.grant?.purpose !== purpose) throw new PublicationUnavailable();
      const readScope = Object.freeze({ tenantId: scope.tenantId, occurrenceId: scope.occurrenceId, inputVersion: scope.inputVersion });
      const grant = r.grant; const generation = r.generation;
      let active = true;
      let expected: SundayState | null = null;
      const assertCurrent = async (actualTx: PublicationTx, actualScope: SundayMatchScope) => {
        if (!active || actualTx !== tx || actualScope.tenantId !== readScope.tenantId
          || actualScope.occurrenceId !== readScope.occurrenceId || actualScope.inputVersion !== readScope.inputVersion
          || runtime.get(tx) !== r || r.generation !== generation || r.grant !== grant
          || !r.occurrenceLocked || !r.inputsLocked || !r.authority) throw new PublicationUnavailable();
        const isolation = await tx.query<{ transaction_isolation: string }>("SHOW transaction_isolation");
        if (isolation[0]?.transaction_isolation !== "read committed") throw new PublicationUnavailable();
        const current = await deps.currentPurpose(tx, readScope, grant.actorId, purpose, grant.mode);
        if (!current || current.tenantId !== grant.tenantId || current.occurrenceId !== grant.occurrenceId
          || current.actorId !== grant.actorId || current.purpose !== purpose || current.mode !== grant.mode
          || current.authorityRevision !== grant.authorityRevision) throw new PublicationUnavailable();
        const context = await tx.query<{ tenant_id: string; actor_id: string }>(
          "SELECT current_setting('seats.tenant_id', true) AS tenant_id, current_setting('seats.actor_id', true) AS actor_id");
        if (context[0]?.tenant_id !== grant.tenantId || context[0]?.actor_id !== grant.actorId) throw new PublicationUnavailable();
        const state = await repo.readState(tx, readScope);
        if (state.scope.inputVersion !== readScope.inputVersion) throw new PublicationVersionConflict();
        if (!state.planningAllowed || state.mode !== grant.mode) throw new PublicationUnavailable();
        if (expected && (JSON.stringify(state.revisions) !== JSON.stringify(expected.revisions)
          || state.occurrenceDate !== expected.occurrenceDate || state.automaticPublishBefore !== expected.automaticPublishBefore
          || state.eventPublishBefore !== expected.eventPublishBefore)) throw new PublicationVersionConflict();
        expected ??= state;
        // Each check awaits real ports: revalidate lifecycle after those awaits.
        if (!active || runtime.get(tx) !== r || r.generation !== generation || r.grant !== grant) throw new PublicationUnavailable();
      };
      const access = Object.freeze({ scope: readScope, assertCurrent }) as HeldPublicationSupplyAccess<PublicationTx>;
      try {
        await assertCurrent(tx, readScope);
        const result = preparing
          ? await deps.preparationSupply!.yesOffersForHeldPreparation(readScope,tx,access)
          : await deps.heldSupply!.yesOffersForHeldPublication(readScope, tx, access);
        await assertCurrent(tx, readScope);
        if (!result.ok) return null;
        if (result.snapshot.scope.tenantId !== readScope.tenantId || result.snapshot.scope.occurrenceId !== readScope.occurrenceId
          || result.snapshot.scope.inputVersion !== readScope.inputVersion) throw new PublicationVersionConflict();
        return result.snapshot;
      } finally { active = false; }
    },
    async readContext(tx, scope) { bound(tx, scope); return deps.context(tx, scope); },
    async saveProposal(tx, proposal) {
      bound(tx, proposal);
      if (!deps.candidateFingerprint.trim()) throw new PublicationUnavailable();
      const v = proposal.revisions;
      if (recheckProposalSource) assertCurrentProposalState(proposal, await repo.readState(tx, proposal));
      await tx.query(`INSERT INTO dispatch_proposal (tenant_id,occurrence_id,proposal_id,tenant_version,input_version,progress_version,
        occurrence_revision,previous_plan_revision,policy_revision,config_revision,seed,candidate_fingerprint,result,publication_mode,created_at)
        VALUES ($1::uuid,$2::uuid,$3::uuid,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,clock_timestamp())`,
        [...keyParams(proposal), proposal.proposalId, numeric(v.tenant), numeric(v.input), numeric(v.progress), numeric(v.occurrence), numeric(v.plan), v.policy, v.config, proposal.seed, deps.candidateFingerprint, JSON.stringify(proposal.result), proposal.mode ?? "weekly_automatic"]);
      if (recheckProposalSource) assertCurrentProposalState(proposal, await repo.readState(tx, proposal));
    },
    async readProposal(tx, key, proposalId) {
      bound(tx, key);
      const rows = await tx.query<{ proposal_id: string; tenant_version: number; input_version: number; progress_version: number; occurrence_revision: number; previous_plan_revision: number; policy_revision: string; config_revision: string; seed: number; result: StoredProposal["result"]; publication_mode: PublicationMode }>(
        `SELECT proposal_id::text,tenant_version,input_version,progress_version,occurrence_revision,previous_plan_revision,policy_revision,config_revision,seed,result,publication_mode
        FROM dispatch_proposal WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid AND proposal_id=$3::uuid`, [...keyParams(key), proposalId]);
      const r = rows[0];
      return r ? { ...key, proposalId: r.proposal_id, seed: r.seed, result: r.result, mode: r.publication_mode,
        revisions: { tenant: String(r.tenant_version), input: String(r.input_version), progress: String(r.progress_version), occurrence: String(r.occurrence_revision), plan: String(r.previous_plan_revision), policy: r.policy_revision, config: r.config_revision } } : null;
    },
    async eventCutoffClosed(tx, proposal) {
      const r = bound(tx, proposal);
      const grant = r.grant;
      if (r.isolation !== "publication" || !r.occurrenceLocked || !r.inputsLocked ||
          grant?.purpose !== "publish" || grant.mode !== "leader_event") throw new PublicationUnavailable();
      const generation = r.generation;
      // Normal matching sources expire at publish_at. Classify the refusal on the
      // locked, current prepared edition before reading those sources.
      const rows = await tx.query(`SELECT 1 FROM dispatch_proposal p
        JOIN occurrence o USING (tenant_id, occurrence_id)
        JOIN tenant_stream s USING (tenant_id)
        JOIN one_off_event e USING (tenant_id, occurrence_id)
        JOIN one_off_event_revision h ON h.tenant_id=e.tenant_id AND h.occurrence_id=e.occurrence_id
          AND h.revision=o.revision AND h.preview_digest=e.preview_digest AND h.draft=e.draft AND h.status=o.status
        JOIN dispatch_planning_context c ON c.tenant_id=o.tenant_id AND c.occurrence_id=o.occurrence_id
        WHERE p.tenant_id=$1::uuid AND p.occurrence_id=$2::uuid AND p.proposal_id=$3::uuid
          AND p.publication_mode='leader_event' AND o.kind='one_off' AND o.status='scheduled'
          AND o.revision=p.occurrence_revision AND o.publication_revision=p.previous_plan_revision
          AND o.input_version=p.input_version AND o.progress_version=p.progress_version AND s.version=p.tenant_version
          AND NOT c.held AND c.event_publish_before=e.publish_at AND clock_timestamp()>=e.publish_at`,
        [...keyParams(proposal), proposal.proposalId]);
      assertGeneration(tx, r, generation, grant);
      return rows.length === 1;
    },
    async lockOccurrence(tx, key) {
      const captured = Object.freeze({ tenantId: key.tenantId, occurrenceId: key.occurrenceId });
      const r = bound(tx, captured);
      r.occurrenceLocked = false; r.inputsLocked = false; r.resourcesLocked = false; r.generation++;
      const generation = r.generation; const grant = r.grant;
      const rows = await tx.query(`SELECT occurrence_id FROM occurrence WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid FOR UPDATE`, keyParams(captured));
      assertGeneration(tx, r, generation, grant);
      if (rows.length !== 1) throw new PublicationUnavailable();
      r.occurrenceLocked = true;
    },
    async lockInputs(tx, key) {
      const captured = Object.freeze({ tenantId: key.tenantId, occurrenceId: key.occurrenceId });
      const r = bound(tx, captured); if (!r.occurrenceLocked) throw new PublicationUnavailable();
      r.inputsLocked = false; r.generation++;
      const generation = r.generation; const grant = r.grant;
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('seats:occ-input:' || $1 || ':' || $2,0))", keyParams(captured));
      assertGeneration(tx, r, generation, grant);
      await tx.query("SELECT request_id FROM ride_request WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid ORDER BY request_id FOR UPDATE", keyParams(captured));
      assertGeneration(tx, r, generation, grant);
      await tx.query("SELECT offer_id FROM supply_offer WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid ORDER BY offer_id FOR UPDATE", keyParams(captured));
      assertGeneration(tx, r, generation, grant);
      r.inputsLocked = true;
    },
    async lockResources(tx, resources) {
      const captured = resources.map(({ kind, id }) => Object.freeze({ kind, id }))
        .sort((a,b) => `${a.kind}:${a.id}`.localeCompare(`${b.kind}:${b.id}`, "en"));
      const r = bound(tx); if (!r.occurrenceLocked) throw new PublicationUnavailable();
      r.resourcesLocked = false; r.generation++;
      const generation = r.generation; const grant = r.grant;
      for (const resource of captured) {
        // Global driver/physical-vehicle guard deliberately has NO tenant key.
        await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('seats:resource:' || $1 || ':' || $2,0))", [resource.kind, resource.id]);
        assertGeneration(tx, r, generation, grant);
      }
      assertGeneration(tx, r, generation, grant);
      r.resourcesLocked = true;
    },
    async databaseNow(tx) { bound(tx); const r = await tx.query<{ now: string }>("SELECT clock_timestamp()::text AS now"); return r[0]?.now ?? null; },
    async readResourceWindows(tx, scope, offerIds) {
      const captured = Object.freeze({ tenantId: scope.tenantId, occurrenceId: scope.occurrenceId, inputVersion: scope.inputVersion });
      const r = bound(tx, captured); if (!r.resourcesLocked) throw new PublicationUnavailable();
      const generation = r.generation; const grant = r.grant;
      const rows = await tx.query<SourceOffer>(`SELECT o.offer_id::text || ':' || l.leg AS matcher_offer_id, o.offer_id::text,
        l.leg,o.driver_person_id::text AS driver_id,o.vehicle_id::text,l.driver_commitment_id::text,l.vehicle_commitment_id::text,
        least(lower(d.during),lower(v.during))::text AS from_time,greatest(upper(d.during),upper(v.during))::text AS to_time
        FROM supply_offer o JOIN supply_offer_leg l ON l.tenant_id=o.tenant_id AND l.offer_id=o.offer_id
        JOIN resource_commitment d ON d.tenant_id=l.tenant_id AND d.commitment_id=l.driver_commitment_id AND d.resource_kind='driver' AND d.resource_id=o.driver_person_id
        JOIN resource_commitment v ON v.tenant_id=l.tenant_id AND v.commitment_id=l.vehicle_commitment_id AND v.resource_kind='vehicle' AND v.resource_id=o.vehicle_id
        WHERE o.tenant_id=$1::uuid AND o.occurrence_id=$2::uuid AND o.status='confirmed'
        AND o.offer_id::text || ':' || l.leg = ANY($3::text[]) AND NOT isempty(d.during) AND NOT isempty(v.during)
        AND NOT lower_inf(d.during) AND NOT upper_inf(d.during) AND NOT lower_inf(v.during) AND NOT upper_inf(v.during)
        ORDER BY o.offer_id,l.leg FOR UPDATE OF d,v`, [...keyParams(captured), [...offerIds]]);
      assertGeneration(tx, r, generation, grant);
      r.sources.clear();
      for (const source of rows) { if (r.sources.has(source.matcher_offer_id)) throw new PublicationUnavailable(); r.sources.set(source.matcher_offer_id, source); }
      return rows.map((s) => ({ offerId: s.matcher_offer_id, driverCommitmentId: s.driver_commitment_id, vehicleCommitmentId: s.vehicle_commitment_id, from: s.from_time, to: s.to_time }));
    },
    async readReceipt(tx, command) {
      bound(tx, command);
      const rows = await tx.query<{ payload_digest: string; result: { family: string; planId?: string } }>(
        "SELECT payload_digest,result FROM command_receipt WHERE tenant_id=$1::uuid AND actor_id=$2::uuid AND command_id=$3::uuid", [command.tenantId, command.actorId, command.commandId]);
      return rows[0] ? { digest: rows[0].payload_digest, planId: rows[0].result.planId ?? "" } : null;
    },
    async writePublication(tx, submittedPlan, digest) {
      const plan = structuredClone(submittedPlan);
      const r = bound(tx, plan);
      if (!r.occurrenceLocked || !r.resourcesLocked || r.isolation !== "publication" || r.grant?.purpose !== "publish") throw new PublicationUnavailable();
      const v = plan.revisions; const planId = randomUUID(); const nextRevision = String(numeric(v.plan) + 1);
      const advanced = await tx.query(`UPDATE occurrence SET publication_revision=publication_revision+1
        WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid AND status='scheduled' AND input_version=$3 AND progress_version=$4 AND revision=$5 AND publication_revision=$6 RETURNING publication_revision`,
        [...keyParams(plan), numeric(v.input), numeric(v.progress), numeric(v.occurrence), numeric(v.plan)]);
      if (advanced.length !== 1) throw new PublicationVersionConflict();
      const tenant = await tx.query<{ version: number }>("UPDATE tenant_stream SET version=version+1 WHERE tenant_id=$1::uuid AND version=$2 RETURNING version", [plan.tenantId, numeric(v.tenant)]);
      if (tenant.length !== 1) throw new PublicationVersionConflict();
      await tx.query(`INSERT INTO dispatch_plan (tenant_id,occurrence_id,plan_id,plan_revision,proposal_id,published_by,published_at)
        VALUES ($1::uuid,$2::uuid,$3::uuid,$4,$5::uuid,$6::uuid,clock_timestamp())`, [...keyParams(plan), planId, numeric(nextRevision), plan.proposalId, plan.actorId]);
      const previousAssignments = await tx.query<{ assignment_id: string; route_id:string; plan_id:string; plan_revision:number }>(`SELECT a.assignment_id::text,a.route_id::text,r.plan_id::text,p.plan_revision
        FROM dispatch_assignment_leg a JOIN dispatch_route r ON r.tenant_id=a.tenant_id AND r.route_id=a.route_id
        JOIN dispatch_plan p ON p.tenant_id=r.tenant_id AND p.plan_id=r.plan_id
        WHERE a.tenant_id=$1::uuid AND a.occurrence_id=$2::uuid AND a.active ORDER BY a.assignment_id FOR UPDATE OF a`, keyParams(plan));
      for (const previous of previousAssignments) await deps.supersedeAssignmentNotices(tx, plan.tenantId, { assignmentId: previous.assignment_id, olderThanPlanRevision: nextRevision });
      await tx.query(`UPDATE dispatch_contact_grant g SET revoked_at=clock_timestamp() FROM dispatch_assignment_leg a
        WHERE a.tenant_id=$1::uuid AND a.occurrence_id=$2::uuid AND a.active AND g.tenant_id=a.tenant_id AND g.assignment_id=a.assignment_id AND g.revoked_at IS NULL`, keyParams(plan));
      await tx.query("UPDATE dispatch_assignment_person SET active=false WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid AND active", keyParams(plan));
      await tx.query("UPDATE dispatch_assignment_leg SET active=false WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid AND active", keyParams(plan));
      const assignments: PersistedAssignment[] = [];
      for (const route of plan.routes) {
        const source = r.sources.get(route.offerId); const detail = plan.routeDetails.find((d) => d.offerId === route.offerId);
        if (!source || !detail || source.driver_id !== route.driverId || source.leg !== route.direction) throw new PublicationUnavailable();
        for (const kind of ["driver", "vehicle"] as const) {
          const id = kind === "driver" ? source.driver_id : source.vehicle_id;
          const commitmentId = kind === "driver" ? source.driver_commitment_id : source.vehicle_commitment_id;
          const window = plan.resources.find((w) => w.kind === kind && w.id === id && w.commitmentId === commitmentId);
          if (!window) throw new PublicationUnavailable();
          const updated = await tx.query(`UPDATE resource_commitment SET during=tstzrange($5::timestamptz,$6::timestamptz,'[)')
            WHERE tenant_id=$1::uuid AND commitment_id=$2::uuid AND resource_kind=$3 AND resource_id=$4::uuid RETURNING commitment_id`,
            [plan.tenantId, commitmentId, kind, id, window.from, window.to]);
          if (updated.length !== 1) throw new PublicationResourceConflict();
        }
        const routeId = randomUUID();
        await tx.query(`INSERT INTO dispatch_route (tenant_id,occurrence_id,plan_id,route_id,offer_id,direction,driver_person_id,vehicle_id,driver_commitment_id,vehicle_commitment_id,candidate_id,added_minutes,timing_quality)
          VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6,$7::uuid,$8::uuid,$9::uuid,$10::uuid,$11,$12,$13)`,
          [...keyParams(plan), planId, routeId, source.offer_id, source.leg, source.driver_id, source.vehicle_id, source.driver_commitment_id, source.vehicle_commitment_id, route.candidateId, route.addedMinutes, route.timingQuality]);
        for (const leg of detail.legs) {
          const assignmentId = randomUUID();
          await tx.query(`INSERT INTO dispatch_request_revision (tenant_id,request_id,request_version,occurrence_id,pickup_snapshot_id,captured_at)
            SELECT tenant_id,request_id,version,occurrence_id,pickup_snapshot_id,clock_timestamp() FROM ride_request
            WHERE tenant_id=$1::uuid AND request_id=$2::uuid AND occurrence_id=$3::uuid
            ON CONFLICT (tenant_id,request_id,request_version) DO NOTHING`, [plan.tenantId,leg.requestId,plan.occurrenceId]);
          const inserted = await tx.query(`INSERT INTO dispatch_assignment_leg (tenant_id,assignment_id,occurrence_id,route_id,request_id,request_version,direction,pickup_snapshot_id,active)
            SELECT $1::uuid,$2::uuid,$3::uuid,$4::uuid,q.request_id,q.version,$6,q.pickup_snapshot_id,true FROM ride_request q
            JOIN request_leg l ON l.tenant_id=q.tenant_id AND l.request_id=q.request_id AND l.leg=$6
            WHERE q.tenant_id=$1::uuid AND q.request_id=$5::uuid AND q.occurrence_id=$3::uuid AND l.intent='required' AND l.state IN ('confirmed','assigned','unmet') RETURNING assignment_id`,
            [plan.tenantId, assignmentId, plan.occurrenceId, routeId, leg.requestId, leg.direction]);
          if (inserted.length !== 1) throw new PublicationVersionConflict();
          for (const personId of leg.personIds) await tx.query(`INSERT INTO dispatch_assignment_person (tenant_id,assignment_id,occurrence_id,request_id,direction,person_id,active)
            SELECT $1::uuid,$2::uuid,$3::uuid,$4::uuid,$5,$6::uuid,true FROM request_rider_leg r WHERE r.tenant_id=$1::uuid AND r.request_id=$4::uuid AND r.occurrence_id=$3::uuid AND r.person_id=$6::uuid AND r.leg=$5 AND r.active RETURNING person_id`,
            [plan.tenantId, assignmentId, plan.occurrenceId, leg.requestId, leg.direction, personId]).then((rows) => { if (rows.length !== 1) throw new PublicationVersionConflict(); });
          const assigned = await tx.query(`UPDATE request_leg SET state='assigned'
            WHERE tenant_id=$1::uuid AND request_id=$2::uuid AND leg=$3 AND intent='required'
              AND state IN ('confirmed','assigned','unmet') RETURNING leg`, [plan.tenantId, leg.requestId, leg.direction]);
          if (assigned.length !== 1) throw new PublicationVersionConflict();
          assignments.push({ assignmentId, routeId, requestId: leg.requestId, direction: leg.direction, driverId: source.driver_id, personIds: leg.personIds });
        }
        for (const [i,s] of detail.stops.entries()) await tx.query("INSERT INTO dispatch_stop (tenant_id,route_id,position,place_id,place_revision,offset_minutes) VALUES ($1::uuid,$2::uuid,$3,$4,$5,$6)", [plan.tenantId,routeId,i,s.placeId,s.revision,s.offsetMinutes]);
        for (const o of detail.occupants) await tx.query("INSERT INTO dispatch_segment_occupant (tenant_id,route_id,segment_index,person_id,occupant_role) VALUES ($1::uuid,$2::uuid,$3,$4::uuid,$5)", [plan.tenantId,routeId,o.segment,o.personId,o.role]);
      }
      // Explicit unmet legs remain unmet; return is never inferred from outbound.
      for (const unmet of plan.result.unmet) {
        const updated = await tx.query(`UPDATE request_leg SET state='unmet' WHERE tenant_id=$1::uuid
          AND request_id::text || ':' || leg=$3 AND intent='required' AND state IN ('confirmed','assigned','unmet')
          AND request_id IN (SELECT request_id FROM ride_request WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid)
          RETURNING leg`, [...keyParams(plan),unmet.legId]);
        if (updated.length !== 1) throw new PublicationVersionConflict();
      }
      if (!assignmentTiming) throw new PublicationUnavailable();
      const timing = await persistPublicationAssignmentTiming(tx, plan, planId, assignments, assignmentTiming);
      const observedEffects = await deps.recipientEffects(tx, structuredClone(plan), planId, nextRevision, structuredClone(assignments));
      if (!observedEffects) throw new PublicationUnavailable();
      // Persist both witnesses from one current-effects observation. A caller's
      // retained object must not change the notice between awaited SQL writes.
      const effects = structuredClone(observedEffects);
      for (const g of effects.grants) {
        const a = assignments.find((a) => a.assignmentId === g.assignmentId && a.driverId === g.driverPersonId && a.personIds.includes(g.subjectPersonId));
        if (!a || !g.contactRevision || !g.authorityRevision) throw new PublicationUnavailable();
        await tx.query(`INSERT INTO dispatch_contact_grant (tenant_id,assignment_id,subject_person_id,driver_person_id,contact_revision,authority_revision,granted_at,expires_at)
          VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5,$6,clock_timestamp(),$7::timestamptz)`, [plan.tenantId,g.assignmentId,g.subjectPersonId,g.driverPersonId,g.contactRevision,g.authorityRevision,g.expiresAt]);
      }
      for (const n of effects.notices) {
        if (n.tenantId !== plan.tenantId || n.occurrenceId !== plan.occurrenceId || n.planRevision !== nextRevision || n.occurrenceRevision !== v.occurrence
          || !["member","companionship"].includes(n.recipientKind) || !n.contactRevision || !n.consentRevision || !n.recipientAuthorityRevision
          || !["driver","requester","companionship"].includes(n.recipientAudience)
          || !Array.isArray(n.aboutPersonIds) || n.aboutPersonIds.length===0 || new Set(n.aboutPersonIds).size!==n.aboutPersonIds.length
          || !Array.isArray(n.displayedSubjectIds)||JSON.stringify([...n.displayedSubjectIds].sort())!==JSON.stringify([...n.aboutPersonIds].sort())
          || !n.params || typeof n.params !== "object" || Array.isArray(n.params)
          || !["assignment","changed_assignment","cancellation"].includes(n.purpose)
          || (n.purpose === "cancellation" && (n.template !== "cancellation" || Object.keys(n.params).length !== 0))
          || (n.purpose === "changed_assignment"
            ? !["changed_pickup","other_plan_change"].includes(n.changeClass ?? "")
            : n.changeClass !== undefined || n.expiresAt !== null)) throw new PublicationUnavailable();
        const linked=[...new Set([...(n.assignmentIds??[]),...(n.assignmentId?[n.assignmentId]:[])])];
        // Producer subjects must belong to the exact linked current assignments.
        // Older cancellation lineage needs the canonical prior-subject reader;
        // it cannot borrow a current unrelated party or browser-provided roster.
        for (const person of n.aboutPersonIds) {
          const source = assignments.filter(a=>linked.includes(a.assignmentId)&&a.personIds.includes(person));
          if (source.length>0) {
            if (n.recipientAudience==="driver" && source.some(a=>a.driverId!==n.recipientPersonId)) throw new PublicationUnavailable();
          } else {
            // Cancellation/change may refer to immutable people from an older
            // assignment. Preserve that lineage without restoring its access.
            const oldIds=linked.filter(id=>previousAssignments.some(a=>a.assignment_id===id));
            if(n.purpose==="assignment"||oldIds.length===0)throw new PublicationUnavailable();
            const oldPeople=await tx.query<{person_id:string;driver_person_id:string}>(`SELECT ap.person_id::text,r.driver_person_id::text
              FROM dispatch_assignment_person ap JOIN dispatch_assignment_leg a ON a.tenant_id=ap.tenant_id AND a.assignment_id=ap.assignment_id
              JOIN dispatch_route r ON r.tenant_id=a.tenant_id AND r.route_id=a.route_id AND r.occurrence_id=a.occurrence_id
              WHERE ap.tenant_id=$1::uuid AND ap.person_id=$2::uuid AND ap.assignment_id=ANY($3::uuid[]) AND a.occurrence_id=$4::uuid
              FOR SHARE OF ap,a,r`,[plan.tenantId,person,oldIds,plan.occurrenceId]);
            if(oldPeople.length===0||oldPeople.some(row=>row.person_id!==person||(n.recipientAudience==="driver"&&row.driver_person_id!==n.recipientPersonId)))throw new PublicationUnavailable();
          }
        }
        const outboxId = randomUUID();
        await tx.query(`INSERT INTO domain_outbox (tenant_id,outbox_id,command_id,intent,payload,created_at)
          VALUES ($1::uuid,$2::uuid,$3::uuid,'messaging.dispatch',$4::jsonb,clock_timestamp())`, [plan.tenantId,outboxId,plan.commandId,JSON.stringify({ ...n,planId,outboxId,eventType:"dispatch.publication_notice",messagingPurpose:"messaging.dispatch",permittedPersonIds:[n.recipientPersonId] })]);
        await tx.query(`INSERT INTO dispatch_publication_notice (tenant_id,occurrence_id,plan_id,outbox_id,logical_key,recipient_person_id,contact_revision,consent_revision,recipient_authority_revision,template,template_version,locale,purpose,params,expires_at,recipient_audience,occurrence_revision,change_class)
          VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5,$6::uuid,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15::timestamptz,$16,$17,$18)`,
          [...keyParams(plan),planId,outboxId,n.logicalKey,n.recipientPersonId,n.contactRevision,n.consentRevision,n.recipientAuthorityRevision,n.template,n.templateVersion,n.locale,n.purpose,JSON.stringify(n.params),n.expiresAt,n.recipientAudience,numeric(n.occurrenceRevision),n.changeClass ?? null]);
        for (const person of n.aboutPersonIds) await tx.query(`INSERT INTO dispatch_notice_subject (tenant_id,source_outbox_id,person_id)
          VALUES ($1::uuid,$2::uuid,$3::uuid)`,[plan.tenantId,outboxId,person]);
        if (assignments.length>0 && linked.length===0) throw new PublicationUnavailable();
        for (const assignmentId of linked) {
          const active=assignments.find(a=>a.assignmentId===assignmentId);
          const old=previousAssignments.find(a=>a.assignment_id===assignmentId);
          if (!active && (!old || n.purpose==="assignment")) throw new PublicationUnavailable();
          await tx.query(`INSERT INTO dispatch_notice_assignment (tenant_id,source_outbox_id,assignment_id,route_id,plan_id,plan_revision)
            VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6)`,[plan.tenantId,outboxId,assignmentId,active?.routeId??old!.route_id,active?planId:old!.plan_id,active?numeric(nextRevision):old!.plan_revision]);
        }
      }
      await tx.query("INSERT INTO dispatch_publication_audit (tenant_id,audit_id,plan_id,actor_id,event_class,recorded_at) VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,'published',clock_timestamp())", [plan.tenantId,randomUUID(),planId,plan.actorId]);
      await tx.query(`INSERT INTO command_receipt (tenant_id,actor_id,command_id,payload_digest,result,committed_version,created_at)
        VALUES ($1::uuid,$2::uuid,$3::uuid,$4,$5::jsonb,$6,clock_timestamp())`, [plan.tenantId,plan.actorId,plan.commandId,digest,JSON.stringify({family:"committed",planId,planRevision:nextRevision,occurrenceId:plan.occurrenceId,commandId:plan.commandId,committedVersion:tenant[0]!.version}),tenant[0]!.version]);
      // All notice/grant/audit/receipt awaits are bracketed by actual source and
      // policy observations. Rotation/expiry aborts the same transaction.
      await timing.assertCurrent();
      return { planId };
    },
  };
  return repo;
}
