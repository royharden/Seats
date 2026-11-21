/** The existing original request/private session and confirmed Tx enclose every acknowledgment. */
import type { Pool } from "pg";
import type { FastifyRequest } from "fastify";
import { setTransactionContext } from "@seats/db";
import { authorizeCurrentPurpose, recheckCurrentPurpose } from "../../../../packages/domain/auth/src/current-purpose.ts";
import { createDriverAckStore, type DriverAckSelection, type DriverAckCommand, type DriverAckView, type DriverAckResult } from "../../../../packages/domain/dispatch/src/driver-ack.ts";
import { lateTransaction, pgLatePool, withConfirmedLateTransaction, type LateScope, type LateSql } from "../../../../packages/domain/late/src/postgres.ts";
import type { AuthContext } from "../platform/session.ts";
export interface DriverAckActions {
  read(request: FastifyRequest, input: LateScope & DriverAckSelection): Promise<DriverAckView | null>;
  record(request: FastifyRequest, input: LateScope & { command: DriverAckCommand }): Promise<DriverAckResult>;
}
export class DriverAckAccessDenied extends Error {
  constructor(readonly statusCode: 401 | 403 | 422) { super("That is not available."); }
}
export function createOriginalRequestDriverAckActions(ports: { pool: Pool; auth: AuthContext }): DriverAckActions {
  const { pool, auth } = ports, commandPool = pgLatePool(pool);
  async function run<T>(request: FastifyRequest, scope: LateScope, work: (store: ReturnType<typeof createDriverAckStore>, db: LateSql) => Promise<T>) {
    const original = await auth.session(request); if (!original) throw new DriverAckAccessDenied(401);
    if (!auth.csrfAllows(request, original)) throw new DriverAckAccessDenied(403);
    return withConfirmedLateTransaction(commandPool, async db => {
      const tx = lateTransaction(db);
      if (await auth.currentSession(tx, request) !== original) throw new DriverAckAccessDenied(401);
      const ward = await auth.ward(tx, request, scope.tenantId);
      if (!ward.ok) throw new DriverAckAccessDenied(ward.status);
      if (ward.actor.tenantId !== scope.tenantId) throw new DriverAckAccessDenied(403);
      await setTransactionContext(tx, ward.actor);
      const purpose = { ...scope, purpose: "offer-own" as const }, admission = await authorizeCurrentPurpose(tx, original, purpose);
      if (!admission.ok || admission.actor.actorId !== ward.actor.actorId) throw new DriverAckAccessDenied(403);
      const actorId = admission.actor.actorId;
      const result = await work(createDriverAckStore(original), db);
      const finalWard = await auth.ward(tx, request, scope.tenantId);
      if (!finalWard.ok || finalWard.actor.actorId !== actorId || finalWard.actor.tenantId !== scope.tenantId) throw new DriverAckAccessDenied(403);
      const final = await authorizeCurrentPurpose(tx, original, purpose);
      if (!final.ok || final.actor.actorId !== actorId || !await recheckCurrentPurpose(tx, final.grant, purpose)) throw new DriverAckAccessDenied(403);
      // Last awaited operation validates the actual private original token and DB clock.
      if (await auth.currentSession(tx, request) !== original) throw new DriverAckAccessDenied(401);
      return result;
    });
  }
  return Object.freeze({
    async read(request: FastifyRequest, input: LateScope & DriverAckSelection) { const captured = structuredClone(input); return run(request, captured, (store, db) => store.read(db, captured, captured)); },
    async record(request: FastifyRequest, input: LateScope & { command: DriverAckCommand }) { const captured = structuredClone(input); return run(request, captured, (store, db) => store.record(db, captured, captured.command)); },
  });
}
