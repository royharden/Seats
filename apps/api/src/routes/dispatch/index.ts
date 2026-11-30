/** Session-bound publication adapter. Foundation supplies reviewed facts/controls/recipients;
 * absent ports never become a permissive local authority or a production fake. */
import { randomUUID } from "node:crypto";
import { withTransaction } from "@seats/db";
import { commandEnvelopeSchema } from "@seats/shared";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { RouteDeps } from "../../platform/session.ts";
import { authorizeCurrentPurpose } from "../../../../../packages/domain/auth/src/current-purpose.ts";
import { readCurrentPublication } from "../../../../../packages/domain/dispatch/src/current-publication.ts";
import { createSqlPublicationRepository, PublicationTransactionUncertainError,
  type PublicationSqlDependencies, type PublicationTx, type PurposeGrant } from "../../../../../packages/domain/dispatch/src/publication-sql.ts";
import { prepareSundayPlan, publishSundayPlan, type PublicationMode, type Revisions, type SundayKey } from "../../../../../packages/domain/dispatch/src/sunday-publication.ts";

export type PublicationPorts = Omit<PublicationSqlDependencies, "pool" | "currentPurpose" | "lockPublicationAuthority"|"lockPreparationAuthority">;
export interface PublicationRequestContext {
  readonly request: FastifyRequest;
  readonly key: Readonly<SundayKey>;
  readonly actorId: string;
  readonly authenticatedUserId?: string;
  readonly mode: PublicationMode;
  readonly action: "prepare" | "publish";
}
/** Both alternatives require the real assignmentTiming port. The factory is
 * invoked only after canonical session, CSRF and current-purpose admission;
 * it binds the original request, then its readers use each repository-owned Tx.
 * A factory seam alone is not a completed production composition. */
export type DispatchRouteDeps = RouteDeps & (
  | { publication: PublicationPorts; publicationForRequest?: never }
  | { publication?: never; publicationForRequest(context: Readonly<PublicationRequestContext>): PublicationPorts | Promise<PublicationPorts> }
);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const exact = (v: Record<string, unknown>, keys: string[]) => Object.keys(v).length === keys.length && keys.every(k => k in v);
const revisionKeys = ["tenant", "input", "progress", "policy", "config", "occurrence", "plan"];
const revisions = (v: unknown): v is Revisions => object(v) && exact(v, revisionKeys) && revisionKeys.every(k => typeof v[k] === "string" && String(v[k]).trim());
const occurrence = (request: FastifyRequest) => object(request.params) && typeof request.params.occurrenceId === "string" && uuid.test(request.params.occurrenceId) ? request.params.occurrenceId.toLowerCase() : null;

/** Each invocation rechecks canonical session and ward BEFORE protected reads/locks. */
async function purpose(deps: RouteDeps, tx: PublicationTx, request: FastifyRequest, key: SundayKey, operation: "leader-board" | "publish-plan") {
  const ward = await deps.auth.ward(tx, request, key.tenantId);
  if (!ward.ok || ward.actor.tenantId !== key.tenantId) return null;
  const identity = await deps.auth.currentSession(tx, request);
  if (!identity) return null;
  const result = await authorizeCurrentPurpose(tx, identity, { tenantId: key.tenantId, occurrenceId: key.occurrenceId, purpose: operation });
  return result.ok && result.actor.actorId === ward.actor.actorId ? { ...result, authenticatedUserId: identity.userId } : null;
}

/** A genuine current read needs no planning/timing/disclosure substitutions.
 * This limited mount never registers prepare/publish. */
export function registerDispatchReadRoutes(app: FastifyInstance, deps: RouteDeps): void {
  app.get("/v1/dispatch/occurrences/:occurrenceId", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const occurrenceId = occurrence(request), tenant = request.headers["x-seats-ward"];
    if (!occurrenceId || typeof tenant !== "string" || !uuid.test(tenant)) return reply.code(422).send({ family: "invalid_request" });
    const key = { occurrenceId, tenantId: tenant.toLowerCase() };
    try {
      const value = await withTransaction(deps.pool, async tx => {
        await tx.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
        let tenantVersion = "";
        const publication = await readCurrentPublication(tx, key, async (sameTx, sameKey) => {
          const current = await purpose(deps, sameTx, request, sameKey, "leader-board");
          if (!current) return null;
          tenantVersion = current.grant.tenantVersion;
          return { ...sameKey, actorId: current.actor.actorId, audience: "leader" as const, personIds: [], authorityRevision: current.grant.authorityRevision };
        });
        return publication ? { publication, tenantVersion } : null;
      });
      return value ? reply.send(value) : reply.code(403).send({ family: "forbidden" });
    } catch { return reply.code(503).send({ family: "temporarily_unavailable" }); }
  });
}

export function registerDispatchRoutes(app: FastifyInstance, deps: DispatchRouteDeps): void {
  const publicationForRequest = deps.publicationForRequest?.bind(deps), staticPublication = deps.publication;
  registerDispatchReadRoutes(app, deps);
  for (const action of ["prepare", "publish"] as const) app.post(`/v1/dispatch/occurrences/:occurrenceId/${action}`, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const occurrenceId = occurrence(request), parsed = commandEnvelopeSchema.strict().safeParse(request.body);
    if (!occurrenceId || !parsed.success || !object(parsed.data.payload)) return reply.code(422).send({ family: "invalid_request" });
    const payload = parsed.data.payload;
    if (!exact(payload, action === "prepare" ? ["mode"] : ["mode", "proposalId", "expected"])
      || (payload.mode !== "weekly_automatic" && payload.mode !== "leader_event")
      || (action === "publish" && (typeof payload.proposalId !== "string" || !uuid.test(payload.proposalId) || !revisions(payload.expected)
        || String(parsed.data.expected_version) !== payload.expected.tenant))) return reply.code(422).send({ family: "invalid_request" });
    // Snapshot every submitted field before session/CSRF awaits.
    const key = Object.freeze({ occurrenceId, tenantId: parsed.data.tenant_context.toLowerCase() });
    const mode: PublicationMode = payload.mode;
    const expected = action === "publish" ? Object.freeze({ ...(payload.expected as Revisions) }) : null;
    const proposalId = action === "publish" ? String(payload.proposalId).toLowerCase() : randomUUID();
    const commandId = parsed.data.command_id.toLowerCase(), expectedVersion = String(parsed.data.expected_version);
    try {
      const identity = await deps.auth.session(request);
      if (!identity) return reply.code(401).send({ family: "forbidden" });
      if (!deps.auth.csrfAllows(request, identity)) return reply.code(403).send({ family: "forbidden" });
      const admission = await withTransaction(deps.pool, async tx => {
        await tx.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
        return purpose(deps, tx, request, key, "publish-plan");
      });
      if (!admission) return reply.code(403).send({ family: "forbidden" });
      // Publish replay is resolved by the durable command receipt before stale versions.
      if (action === "prepare" && admission.grant.tenantVersion !== expectedVersion) return reply.code(409).send({ family: "version_conflict" });
      const admittedActorId = admission.actor.actorId;
      // Bound to THIS original request and operation. Each repository-owned Tx
      // resolves current storage again; admission's earlier Tx is never reused.
      const resolve = async (tx: PublicationTx, actualKey: SundayKey, actorId: string, operation: "prepare" | "publish", actualMode: PublicationMode): Promise<PurposeGrant | null> => {
        if (actualKey.tenantId !== key.tenantId || actualKey.occurrenceId !== key.occurrenceId
          || actorId !== admittedActorId || operation !== action || actualMode !== mode) return null;
        const current = await purpose(deps, tx, request, actualKey, "publish-plan");
        if (!current || current.actor.actorId !== actorId) return null;
        return { ...actualKey, actorId, purpose: operation, mode: actualMode, authorityRevision: current.grant.authorityRevision };
      };
      const publication = publicationForRequest
        ? await publicationForRequest(Object.freeze({ request, key, actorId: admittedActorId, authenticatedUserId: admission.authenticatedUserId, mode, action }))
        : staticPublication;
      // Runtime JS callers cannot omit timing even if they bypass the TS type.
      if (!publication || typeof publication.assignmentTiming !== "function") throw new Error("Publication composition unavailable.");
      const repo = createSqlPublicationRepository({ ...publication, pool: deps.pool,
        lockPreparationAuthority:(tx,k,actor,m)=>resolve(tx,k,actor,"prepare",m),
        currentPurpose: resolve, lockPublicationAuthority: (tx, k, actor, m) => resolve(tx, k, actor, "publish", m) });
      if (action === "prepare") {
        const proposal = await prepareSundayPlan(repo, key, admission.actor.actorId, proposalId, mode);
        return proposal ? reply.send({ proposalId: proposal.proposalId, expected: proposal.revisions, mode,
          coveredLegs: proposal.result.coveredLegIds.length, unmetLegs: proposal.result.unmet.length })
          : reply.code(409).send({ family: "temporarily_unavailable" });
      }
      const result = await publishSundayPlan(repo, { ...key, actorId: admission.actor.actorId, commandId, proposalId, expected: expected!, mode });
      return reply.code(result.family === "committed" || result.family === "already_applied" ? 200 : result.family === "forbidden" ? 403 : 409).send(result);
    } catch (error) {
      return reply.code(503).send({ family: error instanceof PublicationTransactionUncertainError ? "transaction_uncertain" : "temporarily_unavailable" });
    }
  });
}
