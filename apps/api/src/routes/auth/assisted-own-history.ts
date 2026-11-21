import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { withTransaction } from "@seats/db";
import { authorizeCurrentPurpose, recheckCurrentPurpose } from "../../../../../packages/domain/auth/src/current-purpose.ts";
import { projectClaimedAssistedHistory } from "../../../../../packages/domain/auth/src/assisted-claim-history.ts";
import { openRetainedOwnHistory, RetainedHistoryUnavailable } from "../../../../../packages/domain/auth/src/retained-own-history.ts";
import { recentSundaySet } from "../../../../../packages/domain/history/window.ts";
const uuid = (v: unknown): v is string => typeof v === "string"
 && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);

export function registerAssistedOwnHistoryRoute(app: FastifyInstance, pool: Pool): void {
 app.get<{Params:{subjectId:string}; Querystring:{showEarlier?:string}}>("/v1/assisted/claims/:subjectId/history", async (request, reply) => {
  reply.header("Cache-Control","no-store");
  const refuse = () => reply.code(403).send({outcome:"refused"});
  const ward = request.headers["x-seats-ward"], subject = request.params.subjectId;
  const earlier = request.query.showEarlier;
  if (!uuid(ward) || !uuid(subject) || Object.keys(request.query).some(key => key !== "showEarlier")
      || (earlier !== undefined && earlier !== "true" && earlier !== "false")) return refuse();
  const tenantId = ward.toLowerCase(), subjectId = subject.toLowerCase();
  const auth = request.server.seatsAuth;
  const initial = auth && await auth.session(request);
  if (!initial) return refuse();
  const {sessionId,userId} = initial;
  const history = await withTransaction(pool, async tx => {
   const current = await auth.currentSession(tx, request);
   if (!current || current.sessionId !== sessionId || current.userId !== userId) return null;
   const grant = await auth.ward(tx, request, tenantId);
   if (!grant.ok || grant.actor.tenantId !== tenantId) return null;
   const actorId = grant.actor.actorId;
   const scope = {tenantId,purpose:"history-own"} as const;
   const access = await authorizeCurrentPurpose(tx,{sessionId,userId},scope);
   if (!access.ok || access.grant.principalId !== actorId) return null;
   const selected = await openRetainedOwnHistory(tx,{sessionId,userId},tenantId,subjectId,actorId);
   const projected = await projectClaimedAssistedHistory(tx,{sessionId,userId},tenantId,subjectId,selected,
    {viewedOn:selected.date,showEarlier:true,config:selected.policy});
   if (projected?.outcome !== "allowed" || projected.audit.actorId !== actorId) return null;
   const finalWard = await auth.ward(tx,request,tenantId);
   const finalSession = await auth.currentSession(tx,request);
   if (!finalWard.ok || finalWard.actor.tenantId !== tenantId || finalWard.actor.actorId !== actorId
       || finalSession?.sessionId !== sessionId || finalSession.userId !== userId) return null;
   if (!await recheckCurrentPurpose(tx,access.grant,scope)) return null;
   const recent = recentSundaySet(projected.value);
   const rows = projected.value.filter(row => earlier === "true" || recent.has(row.sunday))
    .map(({requestedById: _privateId,...visible}) => visible);
   if (!await selected.recheck()) return null;
   return {kind:"rider",rows,hasEarlier:projected.value.some(row => !recent.has(row.sunday))};
  }).catch((error:unknown) => {
   if (error instanceof RetainedHistoryUnavailable || (error instanceof Error && "code" in error && error.code === "42883"))
    return null;
   throw error;
  });
  return history ? reply.send({outcome:"allowed",history}) : refuse();
 });
}
