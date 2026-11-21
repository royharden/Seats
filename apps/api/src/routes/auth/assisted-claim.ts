import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { withTransaction } from "@seats/db";
import {
 AssistedClaimTransitionUnavailableError, transferConfirmedAssistedClaim,
 databaseAssistedClaimStore,
} from "../../../../../packages/domain/auth/src/assisted-claim-transition.ts";

type ClaimBody = {subjectId: string; confirmationId: string; commandId: string; expectedVersion: number};
const uuid = (value: unknown): value is string => typeof value === "string"
 && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
function isCommand(value: unknown): value is ClaimBody {
 if (!value || typeof value !== "object" || Array.isArray(value)) return false;
 const v = value as Record<string, unknown>;
 return Object.keys(v).length === 4 && uuid(v.subjectId) && uuid(v.confirmationId) && uuid(v.commandId)
  && typeof v.expectedVersion === "number" && Number.isSafeInteger(v.expectedVersion)
  && v.expectedVersion > 0 && v.expectedVersion <= 2147483647;
}

/** Mount only with the canonical request authenticator and its restricted pool. */
export function registerAssistedClaimRoute(app: FastifyInstance, pool: Pool): void {
 // The adult supplies private matching facts in their own signed-in session.
 // They need no ward membership and receive no candidate or location data.
 app.post("/v1/assisted/claims/request", async (request, reply) => {
  reply.header("Cache-Control", "no-store");
  const auth = request.server.seatsAuth;
  const identity = auth && await auth.session(request);
  if (!identity || !auth.csrfAllows(request, identity)) return reply.code(403).send({family:"forbidden"});
  const b = request.body as Record<string, unknown> | null;
  if (b && Object.keys(b).length === 2 && typeof b.name === "string" && typeof b.address === "string"
      && b.name.trim() && b.name.length <= 200 && b.address.trim() && b.address.length <= 500) {
   const name = b.name.trim(), address = b.address.trim();
   await withTransaction(pool, async tx => {
    const current = await auth.currentSession(tx, request);
    if (current && current.userId === identity.userId && current.sessionId === identity.sessionId)
     await tx.query("SELECT public.seats_request_assisted_claim($1::uuid,$2::uuid,$3::text,$4::text)",
      [current.sessionId,current.userId,name,address]);
   });
  }
  return reply.code(202).send({status:"received"});
 });
 app.post("/v1/assisted/claims/steward-finalize", async (request, reply) => {
  const refuse = () => reply.code(403).send({family: "forbidden"});
  reply.header("Cache-Control", "no-store");
  const auth = request.server.seatsAuth;
  if (!auth) return refuse();
  const identity = await auth.session(request);
  const tenantId = request.headers["x-seats-ward"];
  const body = request.body;
  if (!identity || !auth.csrfAllows(request, identity) || !uuid(tenantId) || !isCommand(body)) return refuse();
  const command = {tenantId, purpose: "assisted-command", action: "claim", ...body} as const;
  try {
   await withTransaction(pool, async tx => {
    const current = await auth.currentSession(tx, request);
    if (!current || current.userId !== identity.userId || current.sessionId !== identity.sessionId)
     throw new AssistedClaimTransitionUnavailableError();
    await transferConfirmedAssistedClaim(tx, current, command, databaseAssistedClaimStore);
   });
  } catch (error) {
   if (error instanceof AssistedClaimTransitionUnavailableError
       || (error instanceof Error && "code" in error && error.code === "P4C01")) return refuse();
   throw error;
  }
  return reply.code(204).send();
 });
}
