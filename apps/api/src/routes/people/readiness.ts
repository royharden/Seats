/** Actual SQL/domain account boundary; shared root/session/OTP wiring remains with the integration step.
 * Mount with current AuthContext, no caller principal/capabilities. Creates no listener.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { withTransaction, type Tx } from "@seats/db";
import type { Clock, AuthorizedContext } from "@seats/shared";
import { authorizeCurrentPurpose, joinFromApprovedRequest, ownJoinRequest } from "@seats/auth";
import type { LegacyPurposeScope } from "../../../../../packages/domain/auth/src/current-purpose.ts";
import { decideJoinRequest, pendingJoinRequests, loadProfile, mayManage, wardToday, ok, refuse, readSelfDriverFacts, saveSelfMissionaryFact, type Result } from "@seats/people";
import type { CurrentMemberAuth } from "./current-member-facts.ts";
import { registerAccountEntryRoutes, type AccountEntryService, type AccountEntryRateGate } from "../auth/account-entry.ts";

export interface ReadinessDeps {
  pool: Pool; clock: Clock; auth: CurrentMemberAuth;
  entry: AccountEntryService; rateGate: AccountEntryRateGate;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const forbidden = { family: "forbidden", message: "That is not available." };
const invalid = { error: "invalid_request" };
const body = (request: FastifyRequest): Record<string, unknown> => request.body !== null && typeof request.body === "object"
  && !Array.isArray(request.body) ? request.body as Record<string, unknown> : {};

function send(reply: FastifyReply, result: Result<unknown>) {
  return result.ok ? reply.send({ value: result.value })
    : reply.code(result.family === "not_found" ? 404 : result.family === "forbidden" ? 403 : result.family === "version_conflict" ? 409 : 422)
      .send({ family: result.family, message: result.message });
}

/** Read/command function callable by shared bootstrap and other owned route plugins.
 * Purpose is server-selected, ward comes only from actual authorized header/envelope.
 */
export async function withReadinessPurpose<T>(deps: ReadinessDeps, request: FastifyRequest, scope: Omit<LegacyPurposeScope, "tenantId">,
  fn: (tx: Tx, actor: AuthorizedContext) => Promise<Result<T>>): Promise<Result<T>> {
  const session = await deps.auth.session(request);
  if (!session || !deps.auth.csrfAllows(request, session)) return refuse("forbidden", "authority", forbidden.message);
  return withTransaction(deps.pool, async tx => {
    const ward = await deps.auth.ward(tx, request);
    if (!ward.ok) return refuse("forbidden", "authority", forbidden.message);
    const current = await authorizeCurrentPurpose(tx, session, { ...scope, tenantId: ward.actor.tenantId });
    return current.ok ? fn(tx, current.actor) : refuse("forbidden", "authority", forbidden.message);
  });
}

/** Ward-first actual super-leader resolver for D34; no invented occurrence.
 * Audience is explicitly current claimed accounts (may include teen accounts),
 * NOT an adulthood classification or extra guardian/history/disclosure grant.
 * Unclaimed dependent/assisted audiences need their actual scoped adapter; all
 * source-defined minor/guardian requirements remain in the integration obligations.
 */
export async function currentLeaderPurpose(tx:Tx,request:FastifyRequest,deps:Pick<ReadinessDeps,"auth">,
  scope:{wardId:string;occurrenceId:string|null}) {
  const session=await deps.auth.session(request);
  if(!session||!deps.auth.csrfAllows(request,session))return null;
  const ward=await deps.auth.ward(tx,request);
  if(!ward.ok||ward.actor.tenantId!==scope.wardId)return null;
  const current=await authorizeCurrentPurpose(tx,session,{tenantId:scope.wardId,purpose:"leader-board",
    ...(scope.occurrenceId===null?{}:{occurrenceId:scope.occurrenceId})});
  if(!current.ok)return null;
  const people=await tx.query<{person_id:string}>(`SELECT p.person_id::text FROM people_profile p
    JOIN membership m ON m.tenant_id=p.tenant_id AND m.person_id=p.person_id
    WHERE p.tenant_id=$1::uuid AND p.account_state='claimed' AND 'member'=ANY(m.capabilities) ORDER BY p.person_id`,[scope.wardId]);
  const requests=await tx.query<{request_id:string}>(`SELECT r.request_id::text FROM ride_request r
    WHERE r.tenant_id=$1::uuid AND ($2::uuid IS NULL OR r.occurrence_id=$2::uuid)
      AND EXISTS(SELECT 1 FROM request_person rp WHERE rp.tenant_id=r.tenant_id AND rp.request_id=r.request_id)
      AND NOT EXISTS(SELECT 1 FROM request_person rp LEFT JOIN people_profile p
        ON p.tenant_id=rp.tenant_id AND p.person_id=rp.person_id
        WHERE rp.tenant_id=r.tenant_id AND rp.request_id=r.request_id AND (p.person_id IS NULL OR p.account_state<>'claimed'))
    ORDER BY r.request_id`,[scope.wardId,scope.occurrenceId]);
  return {userId:session.userId,sessionId:session.sessionId,principalId:current.actor.actorId,
    authorityRevision:current.grant.authorityRevision,requiredCapability:"super-leader",
    personIds:people.map(p=>p.person_id),requestIds:requests.map(r=>r.request_id),
    permissions:{reviewJoins:true,createEvent:true,publish:scope.occurrenceId!==null}};
}

/** D31 reader.current adapter. Current context only. The ward's ordinary Sunday
 * is for every current member of that ward (the same rule listCoordinatedEvents
 * applies), so a first-time rider or driver can pick it. A one-off event keeps its
 * explicit stored audience: ward super-leader, a stored grant, or the actor's own
 * persisted request/offer; never a blanket all-ward default. Empty stays honest.
 */
export async function currentAuthorizedOccurrences(tx:Tx,actor:AuthorizedContext,from:string,to:string):Promise<string[]|null>{
  const date=(s:string)=>/^\d{4}-\d{2}-\d{2}$/.test(s)&&Number.isFinite(Date.parse(s+"T00:00:00Z"))
    &&new Date(s+"T00:00:00Z").toISOString().slice(0,10)===s;
  if(!date(from)||!date(to)||from>to)return null;
  const rows=await tx.query<{occurrence_id:string}>(`SELECT o.occurrence_id::text FROM occurrence o
    JOIN membership m ON m.tenant_id=o.tenant_id AND m.person_id=$2::uuid
    WHERE o.tenant_id=$1::uuid AND o.local_date BETWEEN $3::date AND $4::date
      AND o.tenant_id=NULLIF(current_setting('seats.tenant_id',true),'')::uuid
      AND m.person_id=NULLIF(current_setting('seats.actor_id',true),'')::uuid AND 'member'=ANY(m.capabilities)
      AND (o.kind='sunday' OR 'super-leader'=ANY(m.capabilities)
        OR EXISTS(SELECT 1 FROM occurrence_member_grant g WHERE g.tenant_id=o.tenant_id AND g.occurrence_id=o.occurrence_id
          AND g.person_id=m.person_id AND g.revoked_at IS NULL)
        OR EXISTS(SELECT 1 FROM ride_request r WHERE r.tenant_id=o.tenant_id AND r.occurrence_id=o.occurrence_id AND r.requested_by=m.person_id)
        OR EXISTS(SELECT 1 FROM supply_offer s WHERE s.tenant_id=o.tenant_id AND s.occurrence_id=o.occurrence_id AND s.driver_person_id=m.person_id))
    ORDER BY o.local_date,o.occurrence_id`,[actor.tenantId,actor.actorId,from,to]);
  return rows.map(row=>row.occurrence_id);
}

export async function registerAccountReadinessRoutes(app: FastifyInstance, deps: ReadinessDeps): Promise<void> {
  app.addHook("onSend", async (_request, reply, payload) => {
    // Preserve the reviewed facade's stronger private/no-store error protection.
    if (reply.getHeader("cache-control") === undefined) reply.header("cache-control", "no-store");
    return payload;
  });
  registerAccountEntryRoutes(app, { auth: deps.auth, entry: deps.entry, rateGate: deps.rateGate });
  app.get<{Querystring:{occurrenceId?:string}}>("/v1/account-entry/driver-facts",async(request,reply)=>{
    const occurrenceId=request.query.occurrenceId;
    if(occurrenceId!==undefined&&!UUID.test(occurrenceId))return reply.code(422).send(invalid);
    return send(reply,await withReadinessPurpose(deps,request,{purpose:"offer-own",...(occurrenceId===undefined?{}:{occurrenceId})},async(tx,actor)=>{
      const today=await wardToday(tx,actor.tenantId,deps.clock.now());
      let date=today;
      if(occurrenceId!==undefined){
        const rows=await tx.query<{local_date:string}>(`SELECT local_date::text FROM occurrence WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid`,[actor.tenantId,occurrenceId]);
        if(!rows[0])return refuse("not_found","occurrence","That is not available.");
        date=rows[0].local_date;
      }
      return readSelfDriverFacts(tx,actor,date,today);
    }));
  });
  app.patch("/v1/account-entry/driver-facts",async(request,reply)=>{
    const input=body(request);
    if(typeof input.expectedRevision!=="number"||!Number.isSafeInteger(input.expectedRevision)||input.expectedRevision<1
      ||typeof input.fullTimeMissionary!=="boolean")return reply.code(422).send(invalid);
    return send(reply,await withReadinessPurpose(deps,request,{purpose:"offer-own"},(tx,actor)=>
      saveSelfMissionaryFact(tx,actor,input.expectedRevision as number,input.fullTimeMissionary as boolean)));
  });
  app.post("/v1/account-entry/accept-join", async (request, reply) => {
    const input = body(request), roles = input.roles;
    // No status token: the applicant came back after losing the page and accepts their own approved request.
    if ((input.statusToken !== undefined && (typeof input.statusToken !== "string" || input.statusToken.length === 0 || input.statusToken.length > 256))
      || !roles || typeof roles !== "object" || Array.isArray(roles)
      || typeof (roles as Record<string, unknown>).rider !== "boolean" || typeof (roles as Record<string, unknown>).driver !== "boolean") return reply.code(422).send(invalid);
    const statusToken = input.statusToken;
    const selected = Object.freeze({ rider: (roles as { rider: boolean }).rider, driver: (roles as { driver: boolean }).driver });
    const session = await deps.auth.session(request);
    if (!session || !deps.auth.csrfAllows(request, session)) return reply.code(403).send(forbidden);
    return send(reply, await withTransaction(deps.pool, async tx => {
      // FIRST in the caller transaction, before any identity/domain row read or
      // lock. The canonical AuthContext checks the original private token binding.
      const current = await deps.auth.currentSession(tx, request);
      if (!current) return refuse("forbidden", "session", forbidden.message);
      return joinFromApprovedRequest(tx, { authUserId: current.userId }, deps.clock, { ...(statusToken === undefined ? {} : { statusToken }), roles: selected });
    }));
  });
  // Where the signed-in applicant's own join request stands, found by their verified number.
  // A POST with the session's CSRF token: it is asked on purpose, never by a link or a prefetch.
  app.post("/v1/account-entry/own-join", async (request, reply) => {
    const session = await deps.auth.session(request);
    if (!session || !deps.auth.csrfAllows(request, session)) return reply.code(403).send(forbidden);
    return send(reply, await withTransaction(deps.pool, async tx => {
      const current = await deps.auth.currentSession(tx, request);
      if (!current) return refuse("forbidden", "session", forbidden.message);
      return ok(await ownJoinRequest(tx, { authUserId: current.userId }));
    }));
  });
  app.get("/v1/account-entry/join-requests", async (request, reply) => send(reply,
    await withReadinessPurpose(deps, request, { purpose: "join-approval" }, (tx, actor) => pendingJoinRequests(tx, actor))));
  app.post<{ Params: { requestId: string } }>("/v1/account-entry/join-requests/:requestId/decision", async (request, reply) => {
    const approve = body(request).approve;
    if (!UUID.test(request.params.requestId) || typeof approve !== "boolean") return reply.code(422).send(invalid);
    return send(reply, await withReadinessPurpose(deps, request, { purpose: "join-approval" },
      (tx, actor) => decideJoinRequest(tx, actor, deps.clock, request.params.requestId, approve)));
  });
  app.get<{ Params: { personId: string } }>("/v1/people/:personId/facts", async (request, reply) => {
    if (!UUID.test(request.params.personId)) return reply.code(422).send(invalid);
    return send(reply, await withReadinessPurpose(deps, request, { purpose: "household-request" }, async (tx, actor) => {
      const profile = await loadProfile(tx, request.params.personId);
      if (!profile || !await mayManage(tx, actor, profile, await wardToday(tx, actor.tenantId, deps.clock.now()))) {
        return refuse("not_found", "person", "That person is not available.");
      }
      return ok({ personId: profile.personId, givenName: profile.givenName, birthDate: profile.birthDate,
        sex: profile.sex, carSeatNeed: profile.carSeatNeed, revision: profile.revision });
    }));
  });
}
