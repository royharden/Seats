import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { canonicalLateId, type AcceptanceSource } from "./acceptance.ts";
import { LateInfrastructureError, resolveLateSource, withConfirmedLateTransaction, writeLateNotices, captureLateNotices,
  type LatePool, type LateScope, type LateSql, type LateNotice } from "./postgres.ts";

export type PublishedChange = {
  commandId: string; expectedInputVersion: number; expectedOccurrenceRevision: number;
  expectedTenantVersion?: number;
} & ({ kind: "cancel_request"; requestId: string; direction: "outbound" | "return" }
  | { kind: "withdraw_offer"; supplyOfferId: string }
  | { kind: "revise_pickup"; requestId: string; pickupSnapshotId: string });
export type ChangeResult = { code: "committed"; commandId: string; affected: number }
  | { code: "forbidden" | "version_conflict" | "idempotency_conflict" | "missing_fact" | "known_policy_denial"; commandId: string };
/** Still required: D29 action-specific own/leader/household authority and D32
 * CURRENT independent validator. A boolean from a browser is never this adapter.
 * For withdrawal/cancellation, repairIds identifies remaining assignments whose
 * promises must be suspended with explicit with-leaders notices after removal.
 * Pickup changes require known allow AND every other promise unchanged.
 */
export interface PublishedChangePolicy {
  authorize(tx: LateSql, scope: LateScope, actorId: string, command: PublishedChange): Promise<boolean>;
  validate(tx: LateSql, scope: LateScope, actorId: string, command: PublishedChange,
    assignments: readonly Assignment[]): Promise<{
      verdict: "allow" | "deny" | "missing_fact";
      otherPromisesUnchanged: boolean;
      repairIds: readonly string[];
      notices: readonly (LateNotice & { planId: string })[];
    }>;
  /** D31/D32 versioned request/pickup + successor assignment writer. Do not
   * overwrite the request's original snapshot while history FKs reference it.
   * Must use this Tx, revalidate strict mode cutoff, retain other promises and
   * return exact superseded target IDs and current revision notice tuples.
   */
  publishPickup(tx: LateSql, scope: LateScope, actorId: string,
    command: Extract<PublishedChange, { kind: "revise_pickup" }>, assignments: readonly Assignment[]): Promise<{
      supersededAssignmentIds: readonly string[]; notices: readonly (LateNotice & { planId: string })[];
    }>;
}
export type Assignment = Record<string, unknown> & {
  assignment_id: string; route_id: string; request_id: string; direction: string;
  driver_id: string; vehicle_id: string;
};

/** Read stored rich lineage in this Tx; never infer an affected intent from its
 * recipient. Historical cancellation bindings remain valid and are not suppressed.
 * Canonical authority/lease acquisition is the caller's separately required port.
 */
async function holdSupersededNotices(db: LateSql, scope: LateScope, affected: readonly string[], commandId: string) {
  if (!affected.length) return;
  const candidates = await db.query<{ source_outbox_id: string }>(`/* late-change:notice-links */
    SELECT source_outbox_id::text FROM dispatch_notice_assignment
    WHERE tenant_id=$1::uuid AND assignment_id=ANY($3::uuid[])
      AND EXISTS (SELECT 1 FROM dispatch_assignment_leg a WHERE a.tenant_id=$1::uuid
        AND a.occurrence_id=$2::uuid AND a.assignment_id=dispatch_notice_assignment.assignment_id)
    ORDER BY source_outbox_id,assignment_id FOR UPDATE`, [scope.tenantId,scope.occurrenceId,affected]);
  for (const sourceId of new Set(candidates.rows.map(r=>r.source_outbox_id))) {
    const source = await db.query<Record<string,unknown>>(`/* late-change:notice-origin */
      SELECT n.*,b.intent,b.payload,p.plan_revision,q.occurrence_revision
      FROM dispatch_publication_notice n JOIN domain_outbox b USING (tenant_id,outbox_id)
      JOIN dispatch_plan p USING (tenant_id,occurrence_id,plan_id)
      JOIN dispatch_proposal q USING (tenant_id,occurrence_id,proposal_id)
      JOIN occurrence o USING (tenant_id,occurrence_id)
      WHERE n.tenant_id=$1::uuid AND n.occurrence_id=$2::uuid AND n.outbox_id=$3::uuid
        AND p.plan_revision<=o.publication_revision AND q.occurrence_revision<=o.revision
      FOR UPDATE OF n,b,p,q,o`, [scope.tenantId,scope.occurrenceId,sourceId]);
    const n=source.rows.length===1?source.rows[0]:undefined;
    const raw=n?.payload;
    if (!n || typeof raw!=="object" || raw===null || Array.isArray(raw)) throw new LateInfrastructureError("invalid notice source");
    const payload=raw as Record<string,unknown>;
    const expected:Record<string,unknown>={ tenantId:scope.tenantId,occurrenceId:scope.occurrenceId,
      outboxId:sourceId,planId:n.plan_id,planRevision:String(n.plan_revision),occurrenceRevision:String(n.occurrence_revision),
      eventType:"dispatch.publication_notice",messagingPurpose:"messaging.dispatch",logicalKey:n.logical_key,
      recipientPersonId:n.recipient_person_id,contactRevision:n.contact_revision,consentRevision:n.consent_revision,
      recipientAuthorityRevision:n.recipient_authority_revision,template:n.template,templateVersion:n.template_version,
      locale:n.locale,purpose:n.purpose };
    const expirationMatches=n.expires_at===null ? payload.expiresAt===null :
      typeof payload.expiresAt==="string" && Number.isFinite(Date.parse(payload.expiresAt)) &&
      Date.parse(payload.expiresAt)===(n.expires_at instanceof Date?n.expires_at.getTime():Date.parse(String(n.expires_at)));
    if (n.tenant_id!==scope.tenantId || n.occurrence_id!==scope.occurrenceId || n.outbox_id!==sourceId ||
      n.intent!=="messaging.dispatch" || Object.entries(expected).some(([k,v])=>payload[k]!==v) ||
      !["assignment","changed_assignment","cancellation"].includes(String(n.purpose)) ||
      !["member","companionship"].includes(String(payload.recipientKind)) ||
      !["en","es","pt-BR"].includes(String(n.locale)) || !expirationMatches ||
      !isDeepStrictEqual(payload.params,n.params) || !isDeepStrictEqual(payload.permittedPersonIds,[n.recipient_person_id])) {
      throw new LateInfrastructureError("invalid notice stored envelope");
    }
    const bindings=await db.query<{assignment_id:string;route_id:string;plan_id:string;plan_revision:number}>(`/* late-change:notice-bindings */
      SELECT assignment_id::text,route_id::text,plan_id::text,plan_revision FROM dispatch_notice_assignment
      WHERE tenant_id=$1::uuid AND source_outbox_id=$2::uuid ORDER BY assignment_id FOR UPDATE`,[scope.tenantId,sourceId]);
    const linked=bindings.rows.map(r=>r.assignment_id);
    const rawIds=payload.assignmentIds===undefined?[]:payload.assignmentIds;
    if (!Array.isArray(rawIds) || rawIds.some(id=>typeof id!=="string") ||
      (payload.assignmentId!==undefined && typeof payload.assignmentId!=="string")) throw new LateInfrastructureError("invalid notice assignment payload");
    const payloadIds=[...new Set([...rawIds,...(typeof payload.assignmentId==="string"?[payload.assignmentId]:[])])].sort();
    if (!linked.length || new Set(linked).size!==linked.length || !linked.some(id=>affected.includes(id)) ||
      !isDeepStrictEqual(payloadIds,[...linked].sort())) throw new LateInfrastructureError("invalid notice assignment lineage");
    for (const link of bindings.rows) {
      const actual=await db.query<{assignment_id:string}>(`/* late-change:notice-assignment */
        SELECT a.assignment_id::text FROM dispatch_assignment_leg a
        JOIN dispatch_route r USING (tenant_id,occurrence_id,route_id,direction)
        JOIN dispatch_plan p USING (tenant_id,occurrence_id,plan_id)
        WHERE a.tenant_id=$1::uuid AND a.occurrence_id=$2::uuid AND a.assignment_id=$3::uuid
          AND a.route_id=$4::uuid AND r.plan_id=$5::uuid AND p.plan_revision=$6
        FOR SHARE OF a,r,p`,[scope.tenantId,scope.occurrenceId,link.assignment_id,link.route_id,link.plan_id,link.plan_revision]);
      if (actual.rows.length!==1 || actual.rows[0]!.assignment_id!==link.assignment_id) throw new LateInfrastructureError("invalid notice route/plan binding");
    }
    // A legitimate older cancellation must not disappear merely because its
    // assignment is now inactive or a newer plan references the same recipient.
    if (n.purpose==="cancellation") continue;
    await db.query(`/* late-change:hold */ INSERT INTO late_notice_hold (tenant_id,outbox_id,held_by_command,reason,created_at)
      SELECT $1::uuid,$2::uuid,$3::uuid,'superseded_assignment',clock_timestamp()
      WHERE EXISTS (SELECT 1 FROM dispatch_notice_assignment link
        WHERE link.tenant_id=$1::uuid AND link.source_outbox_id=$2::uuid)
      ON CONFLICT (tenant_id,outbox_id) DO NOTHING`,[scope.tenantId,sourceId,commandId]);
  }
}

/** Concrete scoped SQL mutations against the proposed canonical dispatch tables.
 * All effects, grant revocations, obsolete-message holds and receipts share Tx.
 * NOT installed until the integration step adopts shared schema; scripted checks are not SQL proof.
 */
export async function changePublishedRide(pool: LatePool, requested: LateScope, source: AcceptanceSource,
  submitted: PublishedChange, policy: PublishedChangePolicy): Promise<ChangeResult> {
  const scope = Object.freeze({ tenantId: canonicalLateId(requested.tenantId), occurrenceId: canonicalLateId(requested.occurrenceId) });
  const trustedSource = Object.freeze({ ...source, key: canonicalLateId(source.key) });
  const command = Object.freeze({ ...submitted, commandId: canonicalLateId(submitted.commandId),
    ...(submitted.kind === "withdraw_offer" ? { supplyOfferId: canonicalLateId(submitted.supplyOfferId) } :
      { requestId: canonicalLateId(submitted.requestId), ...(submitted.kind === "revise_pickup" ? { pickupSnapshotId: canonicalLateId(submitted.pickupSnapshotId) } : {}) }) });
  return withConfirmedLateTransaction(pool, async (db) => {
    // Inbound RELEASE/cancellation classification needs its own typed verified
    // origin binding. This mount currently exposes authenticated WEB changes only.
    if (trustedSource.kind !== "session") return { code: "forbidden", commandId: command.commandId };
    let principal = await resolveLateSource(db, scope, trustedSource);
    const result = (code: Exclude<ChangeResult["code"], "committed">): ChangeResult => ({ code, commandId: command.commandId });
    if (!principal) return result("forbidden");
    const locked = await db.query<{ input_version: number; revision: number; tenant_version: number }>(`/* late-change:occurrence */
      SELECT o.input_version,o.revision,t.version AS tenant_version FROM occurrence o JOIN tenant_stream t USING (tenant_id)
      WHERE o.tenant_id=$1::uuid AND o.occurrence_id=$2::uuid FOR UPDATE OF o,t`,
    [scope.tenantId, scope.occurrenceId]);
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended('seats:occ-input:' || $1 || ':' || $2,0))", [scope.tenantId, scope.occurrenceId]);
    principal = await resolveLateSource(db, scope, trustedSource);
    if (!principal || !await policy.authorize(db, scope, principal.actor_id, command)) return result("forbidden");
    const actor = principal.actor_id;
    const requireCurrentAuthority = async () => {
      const current = await resolveLateSource(db, scope, trustedSource);
      if (current?.actor_id !== actor || !await policy.authorize(db, scope, actor, command)) {
        throw new LateInfrastructureError("published change authority changed");
      }
      // The purpose verifier itself is awaited. Its actual implementation must
      // hold canonical authority mutexes; also reject source loss during it.
      const afterPurpose = await resolveLateSource(db, scope, trustedSource);
      if (afterPurpose?.actor_id !== actor) throw new LateInfrastructureError("published change authority changed");
    };
    const digest = createHash("sha256").update(JSON.stringify(["late.published-change.v1", scope.tenantId,
      scope.occurrenceId, actor, command.kind, command.expectedInputVersion, command.expectedOccurrenceRevision, command.expectedTenantVersion ?? null,
      command.kind === "withdraw_offer" ? command.supplyOfferId : command.requestId,
      command.kind === "cancel_request" ? command.direction : command.kind === "revise_pickup" ? command.pickupSnapshotId : null,
    ])).digest("hex");
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`late-command:${scope.tenantId}:${actor}:${command.commandId}`]);
    const old = await db.query<{ payload_digest: string; result: ChangeResult }>(`/* late-change:receipt */
      SELECT payload_digest,result FROM command_receipt WHERE tenant_id=$1::uuid AND actor_id=$2::uuid AND command_id=$3::uuid`,
    [scope.tenantId, actor, command.commandId]);
    if (old.rows[0]) {
      await requireCurrentAuthority();
      return old.rows[0].payload_digest === digest ? old.rows[0].result : result("idempotency_conflict");
    }
    const save = async (outcome: ChangeResult) => {
      // Notice/pickup/policy dependencies may have waited or staged writes. Loss
      // now MUST throw through the transaction owner, never commit a refusal over
      // retained mutations or return a stale committed result.
      await requireCurrentAuthority();
      const written = await db.query(`/* late-change:receipt-write */ INSERT INTO command_receipt
        (tenant_id,actor_id,command_id,payload_digest,result,committed_version,created_at)
        VALUES ($1::uuid,$2::uuid,$3::uuid,$4,$5::jsonb,NULL,clock_timestamp())
        ON CONFLICT (tenant_id,actor_id,command_id) DO NOTHING RETURNING command_id`,
      [scope.tenantId, actor, command.commandId, digest, JSON.stringify(outcome)]);
      if (written.rows.length !== 1) throw new LateInfrastructureError("change receipt race");
      await requireCurrentAuthority();
      return outcome;
    };
    const revision = locked.rows[0];
    if (!revision || revision.revision !== command.expectedOccurrenceRevision ||
      revision.input_version !== command.expectedInputVersion ||
      (command.expectedTenantVersion !== undefined && command.expectedTenantVersion !== revision.tenant_version)) return save(result("version_conflict"));
    // Lock every affected route's requests before offer/resource rows. A party
    // departure can invalidate another rider's remaining promise. The occurrence
    // input mutex above prevents participating writers changing this set mid-read.
    await db.query(`/* late-change:request-locks */ SELECT q.request_id,l.leg
      FROM ride_request q JOIN request_leg l USING (tenant_id,request_id)
      WHERE q.tenant_id=$1::uuid AND q.occurrence_id=$2::uuid AND (
        ($3<>'withdraw_offer' AND q.request_id=$4::uuid) OR EXISTS (
          SELECT 1 FROM dispatch_assignment_leg a JOIN dispatch_route d USING (tenant_id,occurrence_id,route_id,direction)
          WHERE a.tenant_id=q.tenant_id AND a.occurrence_id=q.occurrence_id AND a.request_id=q.request_id AND a.active AND (
            ($3='withdraw_offer' AND d.offer_id=$4::uuid) OR ($3<>'withdraw_offer' AND a.route_id IN (
              SELECT t.route_id FROM dispatch_assignment_leg t WHERE t.tenant_id=$1::uuid AND t.occurrence_id=$2::uuid
                AND t.request_id=$4::uuid AND t.active AND ($5::text IS NULL OR t.direction=$5))))))
      ORDER BY q.request_id,l.leg FOR UPDATE OF q,l`, [scope.tenantId, scope.occurrenceId, command.kind,
      command.kind === "withdraw_offer" ? command.supplyOfferId : command.requestId,
      command.kind === "cancel_request" ? command.direction : null]);
    const target = command.kind === "withdraw_offer"
      ? await db.query(`/* late-change:target-offer */ SELECT offer_id,driver_person_id::text AS driver_id,vehicle_id::text AS vehicle_id FROM supply_offer
          WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid AND offer_id=$3::uuid FOR UPDATE`,
        [scope.tenantId, scope.occurrenceId, command.supplyOfferId])
      : await db.query(`/* late-change:target-request */ SELECT request_id FROM ride_request
          WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid AND request_id=$3::uuid FOR UPDATE`,
        [scope.tenantId, scope.occurrenceId, command.requestId]);
    if (target.rows.length !== 1) return save(result("missing_fact"));
    // Lock both the target AND all current occupants of its route. A supporter
    // departure is not assumed harmless to other riders.
    const targets = await db.query<Assignment>(`/* late-change:assignments */
      SELECT a.assignment_id::text,a.route_id::text,a.request_id::text,a.direction,
        d.driver_person_id::text AS driver_id,d.vehicle_id::text AS vehicle_id
      FROM dispatch_assignment_leg a JOIN dispatch_route d USING (tenant_id,route_id,occurrence_id,direction)
      WHERE a.tenant_id=$1::uuid AND a.occurrence_id=$2::uuid AND a.active AND a.route_id IN (
        SELECT t.route_id FROM dispatch_assignment_leg t JOIN dispatch_route r USING (tenant_id,route_id,occurrence_id,direction)
        WHERE t.tenant_id=$1::uuid AND t.occurrence_id=$2::uuid AND t.active AND
          (($3='withdraw_offer' AND r.offer_id=$4::uuid) OR ($3<>'withdraw_offer' AND t.request_id=$4::uuid AND ($5::text IS NULL OR t.direction=$5))))
      ORDER BY a.assignment_id FOR UPDATE OF a`,
    [scope.tenantId, scope.occurrenceId, command.kind,
      command.kind === "withdraw_offer" ? command.supplyOfferId : command.requestId,
      command.kind === "cancel_request" ? command.direction : null]);
    const resources = new Set<string>();
    for (const row of [...targets.rows, ...(command.kind === "withdraw_offer" ? target.rows : [])]) {
      if (typeof row.driver_id !== "string" || typeof row.vehicle_id !== "string") throw new LateInfrastructureError("missing resource identity");
      resources.add(`seats:resource:driver:${row.driver_id}`); resources.add(`seats:resource:vehicle:${row.vehicle_id}`);
    }
    for (const key of [...resources].sort()) await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [key]);
    const reauthorized = await resolveLateSource(db, scope, trustedSource);
    if (reauthorized?.actor_id !== actor || !await policy.authorize(db, scope, actor, command)) return result("forbidden");
    const returnedDecision = await policy.validate(db, scope, actor, command, targets.rows);
    // Snapshot at the policy handoff, BEFORE reauthorization or another await.
    // The policy may retain and mutate its original collection/objects later.
    const decision = { ...returnedDecision, repairIds: [...returnedDecision.repairIds],
      notices: captureLateNotices(returnedDecision.notices) };
    await requireCurrentAuthority();
    if (command.kind === "revise_pickup" && (decision.verdict !== "allow" || !decision.otherPromisesUnchanged)) {
      return save(result(decision.verdict === "deny" ? "known_policy_denial" : "missing_fact"));
    }
    const directlyAffected = targets.rows.filter((a) => command.kind === "withdraw_offer" ||
      (a.request_id === command.requestId && (command.kind !== "cancel_request" || a.direction === command.direction)));
    const available = new Set(targets.rows.map((a) => a.assignment_id));
    if (decision.repairIds.some((id) => !available.has(id))) throw new LateInfrastructureError("foreign repair assignment");
    // Missing composition after cancellation conservatively removes unsafe promises;
    // it never claims another occupant's route is still valid without validation.
    let notices = decision.notices;
    let ids = command.kind === "revise_pickup" ? [] : [...new Set([
      ...directlyAffected.map((a) => a.assignment_id),
      ...(decision.verdict === "allow" ? decision.repairIds : targets.rows.map((a) => a.assignment_id)),
    ])];
    if (command.kind === "revise_pickup") {
      const returnedPublication = await policy.publishPickup(db, scope, actor, command, targets.rows);
      const published = { ...returnedPublication,
        supersededAssignmentIds: [...returnedPublication.supersededAssignmentIds],
        notices: captureLateNotices(returnedPublication.notices) };
      await requireCurrentAuthority();
      const ownIds = new Set(directlyAffected.map((a) => a.assignment_id));
      if (published.supersededAssignmentIds.some((id) => !ownIds.has(id))) throw new LateInfrastructureError("pickup changed another promise");
      ids = [...published.supersededAssignmentIds]; notices = published.notices;
    }
    const noticed = new Set(notices.flatMap((n) => [...n.assignmentIds]));
    if (ids.some((id) => !noticed.has(id))) throw new LateInfrastructureError("affected promise missing notice lineage");
    if (ids.length) {
      await db.query(`/* late-change:deactivate */ UPDATE dispatch_assignment_leg SET active=false
        WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid AND assignment_id=ANY($3::uuid[])`, [scope.tenantId, scope.occurrenceId, ids]);
      await db.query(`/* late-change:people */ UPDATE dispatch_assignment_person SET active=false
        WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid AND assignment_id=ANY($3::uuid[])`, [scope.tenantId, scope.occurrenceId, ids]);
      await db.query(`/* late-change:revoke */ UPDATE dispatch_contact_grant SET revoked_at=clock_timestamp()
        WHERE tenant_id=$1::uuid AND assignment_id=ANY($2::uuid[]) AND revoked_at IS NULL`, [scope.tenantId, ids]);
      await db.query(`/* late-change:audit */ INSERT INTO dispatch_publication_audit
        (tenant_id,audit_id,plan_id,actor_id,event_class,recorded_at)
        SELECT p.tenant_id,gen_random_uuid(),p.plan_id,$4::uuid,'grant_revoked',clock_timestamp()
        FROM dispatch_plan p WHERE p.tenant_id=$1::uuid AND p.occurrence_id=$2::uuid AND p.plan_id IN (
          SELECT d.plan_id FROM dispatch_route d JOIN dispatch_assignment_leg a USING (tenant_id,route_id)
          WHERE a.tenant_id=$1::uuid AND a.occurrence_id=$2::uuid AND a.assignment_id=ANY($3::uuid[]))`,
      [scope.tenantId, scope.occurrenceId, ids, actor]);
      if (command.kind !== "revise_pickup") await db.query(`/* late-change:unmet */ UPDATE request_leg r SET state='unmet',reason_class=NULL
        FROM dispatch_assignment_leg a WHERE a.tenant_id=$1::uuid AND a.occurrence_id=$2::uuid
          AND a.assignment_id=ANY($3::uuid[]) AND r.tenant_id=a.tenant_id AND r.request_id=a.request_id
          AND r.leg=a.direction AND r.intent='required'`, [scope.tenantId, scope.occurrenceId, ids]);
    }
    if (command.kind === "cancel_request") {
      const cancelled = await db.query(`/* late-change:cancel */ UPDATE request_leg r SET state='cancelled',reason_class='withdrawn'
        FROM ride_request q WHERE r.tenant_id=$1::uuid AND q.occurrence_id=$2::uuid AND q.tenant_id=r.tenant_id
          AND q.request_id=r.request_id AND r.request_id=$3::uuid AND r.leg=$4 AND r.intent='required' RETURNING r.request_id`,
      [scope.tenantId, scope.occurrenceId, command.requestId, command.direction]);
      if (cancelled.rows.length !== 1) throw new LateInfrastructureError("cancelled leg unavailable");
      await db.query(`/* late-change:rider-inactive */ UPDATE request_rider_leg SET active=false
        WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid AND request_id=$3::uuid AND leg=$4`,
      [scope.tenantId, scope.occurrenceId, command.requestId, command.direction]);
    } else if (command.kind === "withdraw_offer") {
      const withdrawn = await db.query(`/* late-change:withdraw */ UPDATE supply_offer SET status='withdrawn',withdrawn_at=clock_timestamp()
        WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid AND offer_id=$3::uuid RETURNING offer_id`,
      [scope.tenantId, scope.occurrenceId, command.supplyOfferId]);
      if (withdrawn.rows.length !== 1) throw new LateInfrastructureError("withdrawn offer unavailable");
      await db.query(`/* late-change:release-resources */ UPDATE resource_commitment c SET during='empty'::tstzrange
        FROM supply_offer_leg l JOIN supply_offer s USING (tenant_id,offer_id)
        WHERE s.tenant_id=$1::uuid AND s.occurrence_id=$2::uuid AND s.offer_id=$3::uuid
          AND c.tenant_id=l.tenant_id AND ((c.commitment_id=l.driver_commitment_id AND c.resource_kind='driver' AND c.resource_id=s.driver_person_id)
            OR (c.commitment_id=l.vehicle_commitment_id AND c.resource_kind='vehicle' AND c.resource_id=s.vehicle_id))
          AND NOT EXISTS (SELECT 1 FROM supply_offer_leg other_leg JOIN supply_offer other_offer USING (tenant_id,offer_id)
            WHERE other_leg.tenant_id=c.tenant_id AND other_offer.status='confirmed' AND other_offer.offer_id<>s.offer_id
              AND c.commitment_id IN (other_leg.driver_commitment_id,other_leg.vehicle_commitment_id))`,
      [scope.tenantId, scope.occurrenceId, command.supplyOfferId]);
    }
    // Hold only intents for plans/recipients actually affected by revoked assignments.
    // D33 rechecks this hold immediately before send; new cancellation notices below
    // get distinct outbox IDs and cannot accidentally resurrect old SMS.
    await holdSupersededNotices(db, scope, ids, command.commandId);
    const advanced = await db.query(`/* late-change:advance */ UPDATE occurrence SET input_version=input_version+1
      WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid AND input_version=$3 AND revision=$4 RETURNING occurrence_id`,
    [scope.tenantId, scope.occurrenceId, command.expectedInputVersion, command.expectedOccurrenceRevision]);
    if (advanced.rows.length !== 1) throw new LateInfrastructureError("occurrence changed during mutation");
    await db.query(`/* late-change:tenant-advance */ UPDATE tenant_stream SET version=version+1 WHERE tenant_id=$1::uuid`, [scope.tenantId]);
    await db.query(`/* late-change:revoke-offers */ UPDATE late_offer SET status='revoked'
      WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid AND status IN ('queued','targeted','farm_out')`, [scope.tenantId, scope.occurrenceId]);
    for (const notice of notices) {
      if (notice.tenantId !== scope.tenantId || notice.occurrenceId !== scope.occurrenceId) throw new LateInfrastructureError("foreign notice");
      await writeLateNotices(db, scope, command.expectedOccurrenceRevision, notice.planId, command.commandId, [notice]);
    }
    return save({ code: "committed", commandId: command.commandId, affected: ids.length });
  });
}
