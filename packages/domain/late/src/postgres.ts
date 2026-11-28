import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { Tx } from "@seats/db";
import { canonicalLateId, type AcceptanceReceipt, type AcceptanceSource, type AcceptanceStore, type AcceptanceTransaction, type ActionablePrompt } from "./acceptance.ts";
import type { InsertionOffer, InsertionState, OfferStatus, RouteVerdict } from "./insertion.ts";

export interface LateSql {
  query<T extends Record<string, unknown>>(sql: string, args?: readonly unknown[]): Promise<{ rows: T[] }>;
}
export interface LateConnection extends LateSql { release(destroy?: boolean): void }
export interface LatePool { connect(): Promise<LateConnection> }
export function pgLatePool(pool: Pool): LatePool {
  return { async connect() {
    const client = await pool.connect();
    return { async query<T extends Record<string, unknown>>(sql: string, args?: readonly unknown[]) {
      const result = await client.query(sql, args ? [...args] : undefined);
      return { rows: result.rows as T[] };
    }, release(destroy = false) { client.release(destroy); } };
  } };
}
export interface LateScope { tenantId: string; occurrenceId: string }
const transactionFacades = new WeakMap<LateSql, Tx>();
/** One actual transaction, one private Tx identity for current-purpose and source
 * custody. Consumers must use this facade instead of reconstructing adapters.
 * Neither a raw connection nor a finished transaction grants this capability.
 */
export function lateTransaction(db: LateSql): Tx {
  const tx = transactionFacades.get(db);
  if (!tx) throw new LateInfrastructureError("late transaction is not active");
  return tx;
}
export interface LateSmsIntakeOrigin {
  inboundId: string; promptId: string; promptRevision: number; receiverId: string;
  bodyDigest: string; contactRevision: string; occurrenceId: string; replyKind: "YES";
}
interface VerifiedLateSource extends Record<string, unknown> {
  actor_id: string; received_at: string; sms_intake?: LateSmsIntakeOrigin;
}
function sameSmsOrigin(original: LateSmsIntakeOrigin, current: LateSmsIntakeOrigin | undefined): boolean {
  return current !== undefined && (["inboundId", "promptId", "promptRevision", "receiverId", "bodyDigest",
    "contactRevision", "occurrenceId", "replyKind"] as const).every((key) => original[key] === current[key]);
}
/** Required for inbound workers BEFORE a forced-RLS origin read. The actual integration-step
 * implementation verifies canonical job/receiver + current lease/purpose and sets
 * transaction-local context from that verified origin, never from requestedScope.
 * No default member/tenant DTO or blanket RLS bypass exists here.
 */
export interface LateIngressContext {
  establish(tx: LateSql, requestedScope: LateScope, inboundId: string): Promise<{
    tenantId: string; actorId: string; receiverId: string;
  } | null>;
}
export interface CurrentLateOffer {
  offerId: string; requestId: string; direction: "outbound" | "return";
  supplyOfferId: string; driverId: string; vehicleId: string; occurrenceRevision: number;
  inputVersion: number; progressVersion: number; pickupWindow: string;
  offerVersion: number; promptRevision: number;
}
/** Purpose-specific CURRENT remaining-route check, still an explicit D29/D32
 * dependency. Session/membership or member facts alone cannot grant this purpose.
 * Must re-read actual occupants/blocks/policy/equipment/consent under this Tx.
 */
export interface LateValidator {
  check(tx: LateSql, scope: LateScope, actorId: string, offer: CurrentLateOffer): Promise<{
    mayAcceptOwnInsertion: boolean; routeVerdict: RouteVerdict; announcedUnchanged: boolean;
  }>;
}
/** Exact D32/D33 publication notice tuple; no names/contact/location in lineage. */
export interface LateNotice extends LateScope {
  recipientAudience:"driver"|"requester"|"companionship";
  aboutPersonIds:readonly string[];
  displayedSubjectIds:readonly string[];
  occurrenceRevision: string; planRevision: string; recipientPersonId: string;
  contactRevision: string; template: string; templateVersion: string;
  params: Readonly<Record<string, string>>; logicalKey: string;
  purpose: "assignment" | "changed_assignment" | "cancellation";
  expiresAt: string | null; locale: "en" | "es" | "pt-BR";
  consentRevision: string; recipientAuthorityRevision: string;
  assignmentIds: readonly string[];
  recipientKind: "member" | "companionship";
}
/** D32 must persist a validated delta using existing commitments, exact published
 * assignment/grant lineage and unchanged other promises. Not a solver/mock fallback.
 */
export interface LatePublicationWriter {
  insert(tx: LateSql, scope: LateScope, offer: CurrentLateOffer, commandId: string): Promise<{
    assignmentId: string; planId: string; notices: readonly LateNotice[];
  }>;
  /** D33 same-Tx exact pre-origin -> committed receipt/outbox lineage recorder.
   * Required for SMS commands; absent binding fails rather than inventing history.
   */
  recordAcceptedIntake?(tx: LateSql, scope: LateScope, tuple: {
    actorId: string; inboundId: string; promptId: string; commandId: string; outboxId: string; commandDigest: string;
  }): Promise<void>;
}
export class LateInfrastructureError extends Error {}
/** Capture the complete authorized batch synchronously at each trusted handoff.
 * String parameter maps and assignment lists belong to the snapshot, never to a
 * caller that can mutate a later notice while an earlier SQL operation waits.
 * Keep generic server fields such as planId for the published-change handoff.
 */
export function captureLateNotices<T extends LateNotice>(notices: readonly T[]): readonly T[] {
  const captured = structuredClone([...notices]);
  for (const n of captured) {
    Object.freeze(n.assignmentIds);Object.freeze(n.aboutPersonIds);Object.freeze(n.displayedSubjectIds); Object.freeze(n.params); Object.freeze(n);
  }
  return Object.freeze(captured);
}
export async function writeLateNotices(db: LateSql, scope: LateScope, revision: number,
  planId: string, commandId: string, notices: readonly LateNotice[], smsIntake?: LateSmsIntakeOrigin): Promise<void> {
  const captured = captureLateNotices(notices);
  for (const n of captured) {
    if (n.tenantId !== scope.tenantId || n.occurrenceId !== scope.occurrenceId ||
      n.occurrenceRevision !== String(revision) || !n.logicalKey || n.assignmentIds.length === 0 ||
      (n.purpose !== "changed_assignment" && n.expiresAt !== null)) throw new LateInfrastructureError("invalid notice lineage");
    if (!/^[1-9][0-9]*$/.test(n.planRevision) || !Number.isSafeInteger(Number(n.planRevision)) ||
      !["member", "companionship"].includes(n.recipientKind)||!["driver","requester","companionship"].includes(n.recipientAudience)
      ||!Array.isArray(n.aboutPersonIds)||n.aboutPersonIds.length===0||new Set(n.aboutPersonIds).size!==n.aboutPersonIds.length
      ||!Array.isArray(n.displayedSubjectIds)||JSON.stringify([...n.displayedSubjectIds].sort())!==JSON.stringify([...n.aboutPersonIds].sort())) throw new LateInfrastructureError("invalid notice plan/recipient");
    const assignments = [...new Set(n.assignmentIds)];
    const header = await db.query<{ plan_id: string; plan_revision: number; occurrence_revision: number }>(`/* late:notice-plan */
      SELECT p.plan_id::text,p.plan_revision,q.occurrence_revision
      FROM dispatch_plan p JOIN dispatch_proposal q USING (tenant_id,occurrence_id,proposal_id)
      JOIN occurrence o USING (tenant_id,occurrence_id)
      WHERE p.tenant_id=$1::uuid AND p.occurrence_id=$2::uuid AND p.plan_id=$3::uuid
        AND p.plan_revision=o.publication_revision AND q.occurrence_revision=o.revision
      FOR SHARE OF p,q,o`, [scope.tenantId,scope.occurrenceId,planId]);
    if (header.rows.length !== 1 || header.rows[0]!.plan_id !== planId || header.rows[0]!.plan_revision !== Number(n.planRevision) ||
      header.rows[0]!.occurrence_revision !== revision) throw new LateInfrastructureError("invalid notice source plan");
    const linked = await db.query<{ tenant_id: string; occurrence_id: string; assignment_id: string; route_id: string;
      plan_id: string; plan_revision: number; active: boolean }>(`/* late:notice-scope */
      SELECT a.tenant_id::text,a.occurrence_id::text,a.assignment_id::text,a.route_id::text,r.plan_id::text,p.plan_revision,a.active
      FROM dispatch_assignment_leg a JOIN dispatch_route r USING (tenant_id,route_id,occurrence_id,direction)
      JOIN dispatch_plan p USING (tenant_id,occurrence_id,plan_id)
      WHERE a.tenant_id=$1::uuid AND a.occurrence_id=$2::uuid AND a.assignment_id=ANY($3::uuid[])
      FOR SHARE OF a,r,p`, [scope.tenantId,scope.occurrenceId,assignments]);
    if (linked.rows.length !== assignments.length || new Set(linked.rows.map(a=>a.assignment_id)).size !== assignments.length ||
      linked.rows.some(a=>a.tenant_id!==scope.tenantId || a.occurrence_id!==scope.occurrenceId || !assignments.includes(a.assignment_id) ||
        !a.route_id || !a.plan_id || !Number.isSafeInteger(a.plan_revision) || a.plan_revision<1 ||
        (n.purpose==="assignment" && (!a.active || a.plan_id!==planId || a.plan_revision!==Number(n.planRevision))))) {
      throw new LateInfrastructureError("notice assignment outside occurrence/plan");
    }
    const people=await db.query<{person_id:string;driver_person_id:string}>(`/* late:notice-subject-scope */
      SELECT ap.person_id::text,r.driver_person_id::text FROM dispatch_assignment_person ap
      JOIN dispatch_assignment_leg a ON a.tenant_id=ap.tenant_id AND a.assignment_id=ap.assignment_id AND a.occurrence_id=ap.occurrence_id
      JOIN dispatch_route r ON r.tenant_id=a.tenant_id AND r.route_id=a.route_id AND r.occurrence_id=a.occurrence_id AND r.direction=a.direction
      WHERE ap.tenant_id=$1::uuid AND ap.occurrence_id=$2::uuid AND ap.assignment_id=ANY($3::uuid[]) AND ap.person_id=ANY($4::uuid[])
        AND ($5<>'assignment' OR (ap.active AND a.active)) FOR SHARE OF ap,a,r`,
      [scope.tenantId,scope.occurrenceId,assignments,[...n.aboutPersonIds],n.purpose]);
    if(n.aboutPersonIds.some(id=>!people.rows.some(p=>p.person_id===id))||people.rows.some(p=>!n.aboutPersonIds.includes(p.person_id)
      ||(n.recipientAudience==="driver"&&p.driver_person_id!==n.recipientPersonId)))throw new LateInfrastructureError("invalid notice subject scope");
    const outbox = randomUUID();
    await db.query(`/* late:notice */ INSERT INTO domain_outbox
      (tenant_id,outbox_id,command_id,intent,payload,created_at)
      VALUES ($1::uuid,$2::uuid,$3::uuid,'messaging.dispatch',$4::jsonb,clock_timestamp())`,
    [scope.tenantId, outbox, commandId, JSON.stringify({
      tenantId: n.tenantId, occurrenceId: n.occurrenceId, occurrenceRevision: n.occurrenceRevision,
      planRevision: n.planRevision, recipientPersonId: n.recipientPersonId, contactRevision: n.contactRevision,
      template: n.template, templateVersion: n.templateVersion, params: n.params, logicalKey: n.logicalKey,
      purpose: n.purpose, expiresAt: n.expiresAt, locale: n.locale, consentRevision: n.consentRevision,
      recipientAuthorityRevision: n.recipientAuthorityRevision, assignmentIds: [...assignments],
      recipientKind: n.recipientKind,recipientAudience:n.recipientAudience,aboutPersonIds:[...n.aboutPersonIds],displayedSubjectIds:[...n.displayedSubjectIds], planId, outboxId: outbox,
      eventType: "dispatch.publication_notice", messagingPurpose: "messaging.dispatch",
      permittedPersonIds: [n.recipientPersonId],
      ...(smsIntake ? { smsIntake } : {}),
    })]);
    await db.query(`/* late:notice-lineage */ INSERT INTO dispatch_publication_notice
      (tenant_id,occurrence_id,plan_id,outbox_id,logical_key,recipient_person_id,contact_revision,
       consent_revision,recipient_authority_revision,template,template_version,locale,purpose,params,expires_at,recipient_audience)
      VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5,$6::uuid,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15::timestamptz,$16)`,
    [scope.tenantId, scope.occurrenceId, planId, outbox, n.logicalKey, n.recipientPersonId, n.contactRevision,
      n.consentRevision, n.recipientAuthorityRevision, n.template, n.templateVersion, n.locale, n.purpose, JSON.stringify(n.params), n.expiresAt,n.recipientAudience]);
    for(const personId of n.aboutPersonIds)await db.query(`/* late:notice-subject */ INSERT INTO dispatch_notice_subject(tenant_id,source_outbox_id,person_id)
      VALUES($1::uuid,$2::uuid,$3::uuid)`,[scope.tenantId,outbox,personId]);
    // Cancellation/changed notices may legitimately refer to historical inactive
    // assignments. Persist their actual old route/plan/revision, not the new header.
    for (const assignment of linked.rows) await db.query(`/* late:notice-assignment */
      INSERT INTO dispatch_notice_assignment (tenant_id,source_outbox_id,assignment_id,route_id,plan_id,plan_revision)
      VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6)`,
    [scope.tenantId,outbox,assignment.assignment_id,assignment.route_id,assignment.plan_id,assignment.plan_revision]);
  }
}
export async function withConfirmedLateTransaction<T>(pool: LatePool, work: (db: LateSql) => Promise<T>): Promise<T> {
  const db = await pool.connect(); let started = false; let committing = false; let discard = false;
  let active = false;
  const scoped: LateSql = Object.freeze({
    async query<T extends Record<string, unknown>>(sql: string, args?: readonly unknown[]) {
      if (!active) throw new LateInfrastructureError("late transaction is not active");
      return db.query<T>(sql, args);
    },
  });
  const tx: Tx = Object.freeze({
    async query<T extends Record<string, unknown>>(sql: string, args?: readonly unknown[]) {
      return (await scoped.query<T>(sql, args)).rows;
    },
  });
  const revoke = () => { active = false; transactionFacades.delete(scoped); };
  try {
    await db.query("BEGIN ISOLATION LEVEL READ COMMITTED"); started = true;
    active = true; transactionFacades.set(scoped, tx);
    const value = await work(scoped);
    // Only the owner may use the raw connection during terminal SQL. Retained
    // work capabilities must not queue a query behind COMMIT/ROLLBACK.
    revoke(); committing = true; await db.query("COMMIT"); return value;
  } catch (error) {
    revoke();
    if (started) {
      try { await db.query("ROLLBACK"); }
      catch { discard = true; throw new LateInfrastructureError("late transaction rollback unconfirmed"); }
    }
    if (!started || committing) discard = true;
    if (committing) throw new LateInfrastructureError("late transaction commit uncertain");
    throw error;
  } finally { revoke(); db.release(discard); }
}
type OfferRow = Record<string, unknown> & {
  offer_id: string; request_id: string; direction: "outbound" | "return";
  supply_offer_id: string; driver_id: string; vehicle_id: string; prompt_id: string;
  version: number; status: OfferStatus; input_version: number; progress_version: number;
  occurrence_revision: number; targeted_at: string | null; wait_until: string | null; pickup_window: string;
  prompt_revision: number;
};
const emptyState = (): InsertionState => ({ now: "", lateClose: "", inputVersion: -1, progressVersion: -1,
  progress: "unknown", departed: false, routeOrigin: "remaining", routeVerdict: "missing_fact",
  announcedCommitmentsUnchanged: false, offers: [], commitments: [], receipts: {}, noticesPending: [] });

export async function resolveLateSource(db: LateSql, scope: LateScope, source: AcceptanceSource, ingress?: LateIngressContext) {
  if (source.kind === "session") {
    if (typeof source.current !== "function") return null;
    const current = await source.current(db, scope);
    if (!current || current.tenantId !== scope.tenantId || current.sessionId !== source.key || !current.actorId) return null;
    const context = await db.query<{tenant_id:string;actor_id:string}>(`/* late:session-context */
      SELECT current_setting('seats.tenant_id',true) AS tenant_id,current_setting('seats.actor_id',true) AS actor_id`);
    if (context.rows.length!==1||context.rows[0]?.tenant_id!==scope.tenantId||context.rows[0]?.actor_id!==current.actorId)return null;
    const clock = await db.query<{received_at:string}>("/* late:source-clock */ SELECT clock_timestamp()::text AS received_at");
    return clock.rows.length===1 && clock.rows[0]?.received_at ? {actor_id:current.actorId,received_at:clock.rows[0].received_at} as VerifiedLateSource : null;
  }
  const ingressContext = source.kind === "inbound-message" ? await ingress?.establish(db, scope, source.key) : undefined;
  if (source.kind === "inbound-message" && (!ingressContext || ingressContext.tenantId !== scope.tenantId)) return null;
  const auth = await db.query<VerifiedLateSource>(`/* late:ingress */
        SELECT person_id::text AS actor_id,received_at::text,
          jsonb_build_object('inboundId',inbound_id::text,'promptId',prompt_id::text,'promptRevision',prompt_revision,
            'receiverId',receiver_id::text,'bodyDigest',body_digest,'contactRevision',contact_revision::text,
            'occurrenceId',occurrence_id::text,'replyKind',reply_kind) AS sms_intake
        FROM seats_late_verified_ingress
        WHERE inbound_id=$1::uuid AND tenant_id=$2::uuid AND signature_verified
          AND sender_binding_current AND stop_precedence_allows_command`, [source.key, scope.tenantId]);
  // Multiple original contexts/senders are never collapsed to an arbitrary row.
  const principal = auth.rows.length === 1 ? auth.rows[0] : undefined;
  if (ingressContext && (principal?.actor_id !== ingressContext.actorId ||
    principal.sms_intake?.receiverId !== ingressContext.receiverId)) return null;
  if (principal) await db.query("SELECT seats_set_context($1::uuid,$2::uuid,$3::text)", [scope.tenantId, principal.actor_id, ""]);
  return principal ?? null;
}

/** Concrete parameterized PostgreSQL repository; proposed-late.sql/shared views
 * and supplied CURRENT validator/publication writer must be installed by the integration step.
 * Scripted-SQL tests do not prove an installed database or actual auth/constraints.
 */
export function postgresAcceptanceStore(pool: LatePool, requestedScope: LateScope,
  validator: LateValidator, publication: LatePublicationWriter, ingress?: LateIngressContext): AcceptanceStore {
  const scope = Object.freeze({ tenantId: canonicalLateId(requestedScope.tenantId), occurrenceId: canonicalLateId(requestedScope.occurrenceId) });
  return { async transaction<T>(work: (tx: AcceptanceTransaction) => Promise<T>): Promise<T> {
    return withConfirmedLateTransaction(pool, async (db) => {
      let bound: { actorId: string; selected: CurrentLateOffer | null; source: AcceptanceSource;
        smsIntake?: LateSmsIntakeOrigin } | null = null;
      const writeReceipt = async (tenant: string, actor: string, id: string, receipt: AcceptanceReceipt) => {
        if (!bound || tenant !== scope.tenantId || actor !== bound.actorId) throw new LateInfrastructureError("unbound receipt");
        const inserted = await db.query(`/* late:receipt-write */ INSERT INTO command_receipt
          (tenant_id,actor_id,command_id,payload_digest,result,committed_version,created_at)
          VALUES ($1::uuid,$2::uuid,$3::uuid,$4,$5::jsonb,NULL,clock_timestamp())
          ON CONFLICT (tenant_id,actor_id,command_id) DO NOTHING RETURNING command_id`,
        [tenant, actor, id, receipt.digest, JSON.stringify(receipt.result)]);
        if (inserted.rows.length !== 1) throw new LateInfrastructureError("receipt race requires retry");
      };
      const tx: AcceptanceTransaction = {
        async lockCurrent(source, offerId) {
          // Pre-command verified ingress, never an already-accepted history join.
          const principal = await resolveLateSource(db, scope, source, ingress);
          if (!principal) return { tenantId: scope.tenantId, sender: null, prompts: [], state: emptyState() };
          const occurrence = await db.query<{ input_version: number; progress_version: number; revision: number; tenant_version: number }>(`/* late:occurrence */
            SELECT o.input_version,o.progress_version,o.revision,t.version AS tenant_version
            FROM occurrence o JOIN tenant_stream t USING (tenant_id)
            WHERE o.tenant_id=$1::uuid AND o.occurrence_id=$2::uuid AND o.status='scheduled'
            FOR UPDATE OF o,t`, [scope.tenantId, scope.occurrenceId]);
          const current = occurrence.rows[0];
          if (!current) return { tenantId: scope.tenantId, sender: null, prompts: [], state: emptyState() };
          await db.query("SELECT pg_advisory_xact_lock(hashtextextended('seats:occ-input:' || $1 || ':' || $2,0))", [scope.tenantId, scope.occurrenceId]);
          // Canonical order: authority -> occurrence -> input -> request ->
          // supply/late offers -> global resources. Lock request rows explicitly;
          // the later offer join must not acquire them in offer-ID order.
          const requests = await db.query(`/* late:request-locks */
            SELECT q.request_id,r.leg FROM ride_request q
            JOIN request_leg r USING (tenant_id,request_id)
            JOIN late_offer l ON l.tenant_id=q.tenant_id AND l.occurrence_id=q.occurrence_id
              AND l.request_id=q.request_id AND l.direction=r.leg
            WHERE q.tenant_id=$1::uuid AND q.occurrence_id=$2::uuid AND l.offer_id=$3::uuid
            ORDER BY q.request_id,r.leg FOR UPDATE OF q,r`, [scope.tenantId, scope.occurrenceId, offerId]);
          if (requests.rows.length !== 1) return { tenantId: scope.tenantId, sender: null, prompts: [], state: emptyState() };
          await db.query(`/* late:supply-locks */ SELECT s.offer_id FROM supply_offer s
            WHERE s.tenant_id=$1::uuid AND s.occurrence_id=$2::uuid AND EXISTS (
              SELECT 1 FROM late_offer l JOIN late_offer selected ON selected.tenant_id=l.tenant_id
                AND selected.occurrence_id=l.occurrence_id AND selected.request_id=l.request_id AND selected.direction=l.direction
              WHERE l.tenant_id=s.tenant_id AND l.supply_offer_id=s.offer_id AND selected.offer_id=$3::uuid)
            ORDER BY s.offer_id FOR UPDATE OF s`, [scope.tenantId, scope.occurrenceId, offerId]);
          const offers = await db.query<OfferRow>(`/* late:offers */
            SELECT l.*,s.driver_person_id::text AS driver_id,s.vehicle_id::text AS vehicle_id,
              l.targeted_at::text,l.wait_until::text
            FROM late_offer l JOIN supply_offer s ON s.tenant_id=l.tenant_id AND s.offer_id=l.supply_offer_id
            JOIN request_leg r ON r.tenant_id=l.tenant_id AND r.request_id=l.request_id AND r.leg=l.direction
            WHERE l.tenant_id=$1::uuid AND l.occurrence_id=$2::uuid AND l.request_id=(
              SELECT request_id FROM late_offer WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid AND offer_id=$3::uuid)
              AND l.direction=(SELECT direction FROM late_offer WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid AND offer_id=$3::uuid)
              AND s.occurrence_id=l.occurrence_id AND s.status='confirmed' AND r.intent='required'
              AND r.state IN ('confirmed','late_pending','assigned','unmet')
             ORDER BY l.offer_id FOR UPDATE OF l`, [scope.tenantId, scope.occurrenceId, offerId]);
          const selected = offers.rows.find((o) => o.offer_id === offerId);
          bound = { actorId: principal.actor_id, selected: null, source: Object.freeze({ ...source }) };
          if (selected) {
            for (const resource of [`seats:resource:driver:${selected.driver_id}`, `seats:resource:vehicle:${selected.vehicle_id}`].sort()) {
              await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [resource]);
            }
          }
          // Read the expected start from canonical SERVER rows after all waits.
          // It is only a comparison argument to D31's four-argument function.
          const canonical = await db.query<{ kind: "sunday" | "one_off"; revision: number; input_version: number;
            starts_at: string; accepts_after: string | null; accepts_before: string | null }>(`/* late:canonical-clock */
            SELECT o.kind,o.revision,o.input_version,
              (CASE WHEN o.kind='one_off' THEN e.starts_at
                    WHEN o.kind='sunday' THEN (o.local_date+o.start_local) AT TIME ZONE t.timezone END)::text AS starts_at,
              w.accepts_after::text,w.accepts_before::text
            FROM occurrence o JOIN tenant t USING (tenant_id)
            LEFT JOIN one_off_event e USING (tenant_id,occurrence_id)
            LEFT JOIN late_window w ON w.tenant_id=o.tenant_id AND w.occurrence_id=o.occurrence_id
              AND w.occurrence_revision=o.revision AND w.event_kind='sunday' AND o.kind='sunday'
            WHERE o.tenant_id=$1::uuid AND o.occurrence_id=$2::uuid AND o.status='scheduled'`,
          [scope.tenantId, scope.occurrenceId]);
          const expected = canonical.rows.length === 1 ? canonical.rows[0] : undefined;
          if (!expected || !Number.isFinite(Date.parse(expected.starts_at)) ||
            expected.revision !== current.revision || expected.input_version !== current.input_version) {
            return { tenantId: scope.tenantId, sender: null, prompts: [], state: emptyState() };
          }
          const clock = await db.query<{ occurrence_kind: string; occurrence_revision: number; input_version: number;
            starts_at: string; db_now: string; timezone: string; insertion_opens_at: string | null; insertion_closes_at: string | null }>(
          `/* late:occurrence-clock */ SELECT * FROM seats_late_occurrence_clock($1::uuid,$2::uuid,$3::integer,$4::timestamptz)`,
          [scope.tenantId, scope.occurrenceId, expected.revision, expected.starts_at]);
          const verified = clock.rows.length === 1 ? clock.rows[0] : undefined;
          const opens = expected.kind === "one_off" ? verified?.insertion_opens_at : expected.accepts_after;
          const closes = expected.kind === "one_off" ? verified?.insertion_closes_at : expected.accepts_before;
          const now = verified ? Date.parse(verified.db_now) : NaN;
          if (!verified || verified.occurrence_kind !== expected.kind || verified.occurrence_revision !== expected.revision ||
            verified.input_version !== expected.input_version || Date.parse(verified.starts_at) !== Date.parse(expected.starts_at) ||
            !verified.timezone || !opens || !closes || !Number.isFinite(now) ||
            !Number.isFinite(Date.parse(opens)) || !Number.isFinite(Date.parse(closes)) ||
            Date.parse(closes) <= Date.parse(opens) || now < Date.parse(opens)) {
            return { tenantId: scope.tenantId, sender: null, prompts: [], state: emptyState() };
          }
          const clockState = { ...current, accepts_before: closes, starts_at: verified.starts_at };
          // Reauthorize session/ingress AFTER waiting. Source must not change person.
          const active = await db.query<{ person_id: string }>(`/* late:current-member */
            SELECT person_id::text FROM membership WHERE tenant_id=$1::uuid AND person_id=$2::uuid`,
          [scope.tenantId, principal.actor_id]);
          let sourceCurrent = active.rows.length === 1;
          if (source.kind === "session") {
            const again = await resolveLateSource(db,scope,source,ingress);
            sourceCurrent &&= again?.actor_id === principal.actor_id;
          } else {
            const again = await db.query<{ actor_id: string }>(`/* late:ingress-current */
              SELECT person_id::text AS actor_id FROM seats_late_verified_ingress WHERE inbound_id=$1::uuid
                AND tenant_id=$2::uuid AND signature_verified AND sender_binding_current AND stop_precedence_allows_command`,
            [source.key, scope.tenantId]);
            sourceCurrent &&= again.rows[0]?.actor_id === principal.actor_id;
          }
          const state = emptyState(); state.inputVersion = current.input_version;
          state.progressVersion = current.progress_version; state.lateClose = clockState.accepts_before;
          const sender = { tenantId: scope.tenantId, actorId: principal.actor_id,
            mayAcceptOwnInsertion: sourceCurrent, receiptAt: principal.received_at };
          // Receipt-only replay still uses current purpose authorization, not membership.
          if (!selected || selected.driver_id !== principal.actor_id) {
            sender.mayAcceptOwnInsertion = false;
            return { tenantId: scope.tenantId, sender, prompts: [], state };
          }
          state.direction = selected.direction; state.meetingStart = clockState.starts_at;
          if (source.kind === "inbound-message") {
            const origin = principal.sms_intake;
            if (!origin || origin.inboundId !== source.key || origin.promptId !== selected.prompt_id ||
              origin.promptRevision !== selected.prompt_revision || origin.occurrenceId !== scope.occurrenceId ||
              origin.replyKind !== "YES" || !/^[0-9a-f]{64}$/i.test(origin.bodyDigest) || !origin.receiverId || !origin.contactRevision) {
              sender.mayAcceptOwnInsertion = false;
              return { tenantId: scope.tenantId, sender, prompts: [], state };
            }
            // Whitelist and freeze server SQL origin; never copy a client or
            // publication-writer object's smsIntake extension into trusted lineage.
            bound.smsIntake = Object.freeze({ inboundId: origin.inboundId, promptId: origin.promptId,
              promptRevision: origin.promptRevision, receiverId: origin.receiverId, bodyDigest: origin.bodyDigest,
              contactRevision: origin.contactRevision, occurrenceId: origin.occurrenceId, replyKind: "YES" });
          }
          bound.selected = { offerId, requestId: selected.request_id, direction: selected.direction,
            supplyOfferId: selected.supply_offer_id, driverId: selected.driver_id, vehicleId: selected.vehicle_id,
            occurrenceRevision: current.revision, inputVersion: current.input_version,
            progressVersion: current.progress_version, pickupWindow: selected.pickup_window,
            offerVersion: selected.version, promptRevision: selected.prompt_revision };
          const verdict = await validator.check(db, scope, principal.actor_id, bound.selected);
          sender.mayAcceptOwnInsertion &&= verdict.mayAcceptOwnInsertion;
          state.routeVerdict = verdict.routeVerdict; state.announcedCommitmentsUnchanged = verdict.announcedUnchanged;
          const progress = await db.query<{ knowledge: "known" | "unknown"; departed: boolean; route_origin: "remaining" | "morning" }>(`/* late:progress */
            SELECT knowledge,departed,route_origin FROM late_progress WHERE tenant_id=$1::uuid
              AND occurrence_id=$2::uuid AND supply_offer_id=$3::uuid AND progress_version=$4 FOR SHARE`,
          [scope.tenantId, scope.occurrenceId, selected.supply_offer_id, current.progress_version]);
          const facts = progress.rows[0];
          if (facts) { state.progress = facts.knowledge; state.departed = facts.departed; state.routeOrigin = facts.route_origin; }
          state.offers = offers.rows.map((o): InsertionOffer => ({ offerId: o.offer_id, requestId: o.request_id,
            driverId: o.driver_id, promptId: o.prompt_id, version: o.version,
            status: o.occurrence_revision === current.revision && o.input_version === current.input_version && o.progress_version === current.progress_version
              ? o.status : "revoked", targetedAt: o.targeted_at, waitUntil: o.wait_until, pickupWindow: o.pickup_window }));
          const winners = await db.query<{ request_id: string; offer_id: string; driver_id: string; command_id: string }>(`/* late:winner */
            SELECT a.request_id::text,COALESCE(w.offer_id,d.offer_id)::text AS offer_id,
              d.driver_person_id::text AS driver_id,COALESCE(w.command_id::text,'') AS command_id
            FROM dispatch_assignment_leg a JOIN dispatch_route d USING (tenant_id,route_id,occurrence_id,direction)
            LEFT JOIN late_winner w ON w.tenant_id=a.tenant_id AND w.assignment_id=a.assignment_id
            WHERE a.tenant_id=$1::uuid AND a.occurrence_id=$2::uuid AND a.request_id=$3::uuid AND a.direction=$4 AND a.active`,
          [scope.tenantId, scope.occurrenceId, selected.request_id, selected.direction]);
          state.commitments = winners.rows.map((w) => ({ requestId: w.request_id, offerId: w.offer_id,
            driverId: w.driver_id, commandId: w.command_id, pickupWindow: selected.pickup_window }));
          const prompts = await db.query<Record<string, unknown> & { tenant_id: string; person_id: string; prompt_id: string; kind: string;
            occurrence_id: string; occurrence_revision: number;
            offer_id: string | null; offer_version: number; input_version: number; progress_version: number }>(`/* late:prompts */
            SELECT * FROM seats_late_actionable_prompt WHERE tenant_id=$1::uuid AND person_id=$2::uuid AND actionable`,
          [scope.tenantId, principal.actor_id]);
          return { tenantId: scope.tenantId, occurrenceRevision: current.revision, tenantVersion: current.tenant_version,
            sender, state, prompts: prompts.rows.map((p): ActionablePrompt => ({
            tenantId: p.tenant_id, actorId: p.person_id, promptId: p.prompt_id,
            kind: p.kind === "insertion" && p.occurrence_id === scope.occurrenceId && p.occurrence_revision === current.revision ? "insertion" : "other-yes",
            offerId: p.offer_id, offerVersion: p.offer_version, inputVersion: p.input_version, progressVersion: p.progress_version })) };
        },
        async readReceipt(tenant, actor, id) {
          if (!bound || tenant !== scope.tenantId || actor !== bound.actorId) throw new LateInfrastructureError("unbound receipt");
          await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`late-command:${tenant}:${actor}:${id}`]);
          const rows = await db.query<{ payload_digest: string; result: AcceptanceReceipt["result"] }>(`/* late:receipt */
            SELECT payload_digest,result FROM command_receipt WHERE tenant_id=$1::uuid AND actor_id=$2::uuid AND command_id=$3::uuid`, [tenant, actor, id]);
          return rows.rows[0] ? { digest: rows.rows[0].payload_digest, result: rows.rows[0].result } : null;
        },
        async wallClock() {
          const result = await db.query<{ now: string }>("SELECT clock_timestamp()::text AS now");
          return result.rows[0]?.now ?? "";
        },
        async writeRefusal(tenant, actor, id, receipt) {
          if (receipt.result.code === "committed") throw new LateInfrastructureError("success is not a refusal");
          await writeReceipt(tenant, actor, id, receipt);
        },
        async stage(tenant, actor, state, id, receipt) {
          if (!bound?.selected || actor !== bound.actorId || tenant !== scope.tenantId) throw new LateInfrastructureError("unbound stage");
          let acceptedOutbox: string | null = null;
          if (receipt.result.code === "committed") {
            const offer = bound.selected;
            if (bound.smsIntake && !publication.recordAcceptedIntake) throw new LateInfrastructureError("accepted-intake recorder not bound");
            const currentPrincipal = await resolveLateSource(db, scope, bound.source, ingress);
            const finalVerdict = await validator.check(db, scope, actor, offer);
            if (currentPrincipal?.actor_id !== actor || !finalVerdict.mayAcceptOwnInsertion ||
              finalVerdict.routeVerdict !== "allow" || !finalVerdict.announcedUnchanged) {
              throw new LateInfrastructureError("late authority or route changed before persistence");
            }
            if (bound.smsIntake && !sameSmsOrigin(bound.smsIntake, currentPrincipal.sms_intake)) throw new LateInfrastructureError("ingress origin changed");
            const written = await publication.insert(db, scope, offer, id);
            // Bind the writer's returned IDs to the actual active assignment of this driver.
            const winner = await db.query<{ assignment_id: string }>(`/* late:win */ INSERT INTO late_winner
              (tenant_id,occurrence_id,request_id,direction,offer_id,assignment_id,command_id)
              SELECT a.tenant_id,a.occurrence_id,a.request_id,a.direction,l.offer_id,a.assignment_id,$7::uuid
              FROM dispatch_assignment_leg a
              JOIN dispatch_route r USING (tenant_id,route_id,occurrence_id,direction)
              JOIN late_offer l ON l.tenant_id=a.tenant_id AND l.occurrence_id=a.occurrence_id
                AND l.request_id=a.request_id AND l.direction=a.direction AND l.supply_offer_id=r.offer_id
              JOIN occurrence o ON o.tenant_id=a.tenant_id AND o.occurrence_id=a.occurrence_id
              JOIN dispatch_plan p ON p.tenant_id=r.tenant_id AND p.occurrence_id=r.occurrence_id AND p.plan_id=r.plan_id
              WHERE a.tenant_id=$1::uuid AND a.occurrence_id=$2::uuid AND a.request_id=$3::uuid
                AND a.direction=$4 AND l.offer_id=$5::uuid AND a.assignment_id=$6::uuid AND a.active
                AND r.driver_person_id=$8::uuid AND r.vehicle_id=$9::uuid AND p.plan_id=$10::uuid
                AND p.plan_revision=o.publication_revision AND o.revision=l.occurrence_revision
                AND o.input_version=l.input_version AND l.version=$11 AND l.status IN ('targeted','farm_out')
              RETURNING assignment_id::text`,
            [tenant, scope.occurrenceId, offer.requestId, offer.direction, offer.offerId, written.assignmentId, id,
              actor, offer.vehicleId, written.planId, offer.offerVersion]);
            if (winner.rows.length !== 1 || winner.rows[0]?.assignment_id !== written.assignmentId) {
              throw new LateInfrastructureError("late publication assignment does not match the locked offer");
            }
            await writeLateNotices(db, scope, offer.occurrenceRevision, written.planId, id, written.notices, bound.smsIntake);
            acceptedOutbox = randomUUID();
            await db.query(`/* late:accepted-event */ INSERT INTO domain_outbox
              (tenant_id,outbox_id,command_id,intent,payload,created_at)
              VALUES ($1::uuid,$2::uuid,$3::uuid,'late.insertion_accepted',$4::jsonb,clock_timestamp())`,
            [tenant, acceptedOutbox, id, JSON.stringify({ tenantId: tenant, occurrenceId: scope.occurrenceId,
              action: "late.accept", actorId: actor, commandId: id, commandDigest: receipt.digest,
              offerId: offer.offerId, promptId: state.offers.find((o) => o.offerId === offer.offerId)!.promptId,
              requestId: offer.requestId, direction: offer.direction, assignmentId: written.assignmentId,
              planId: written.planId, occurrenceRevision: offer.occurrenceRevision,
              inputVersion: offer.inputVersion, progressVersion: offer.progressVersion,
              offerVersion: offer.offerVersion, promptRevision: offer.promptRevision,
              ...(bound.smsIntake ? { smsIntake: bound.smsIntake } : {}),
            })]);
            const advanced = await db.query(`/* late:advance */ UPDATE occurrence SET input_version=input_version+1
              WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid AND revision=$3 AND input_version=$4 RETURNING occurrence_id`,
            [tenant, scope.occurrenceId, offer.occurrenceRevision, offer.inputVersion]);
            if (advanced.rows.length !== 1) throw new LateInfrastructureError("late occurrence changed");
            await db.query(`/* late:tenant-advance */ UPDATE tenant_stream SET version=version+1 WHERE tenant_id=$1::uuid`, [tenant]);
            await db.query(`/* late:invalidate */ UPDATE late_offer SET status='revoked' WHERE tenant_id=$1::uuid
              AND occurrence_id=$2::uuid AND NOT (offer_id=ANY($3::uuid[])) AND status IN ('queued','targeted','farm_out')`,
            [tenant, scope.occurrenceId, state.offers.map((o) => o.offerId)]);
          }
          for (const offer of state.offers) {
            await db.query(`/* late:offer-state */ UPDATE late_offer SET status=$4 WHERE tenant_id=$1::uuid
              AND occurrence_id=$2::uuid AND offer_id=$3::uuid`, [tenant, scope.occurrenceId, offer.offerId, offer.status]);
          }
          await writeReceipt(tenant, actor, id, receipt);
          if (acceptedOutbox && bound.smsIntake) await publication.recordAcceptedIntake!(db, scope, {
            actorId: actor, inboundId: bound.smsIntake.inboundId, promptId: bound.smsIntake.promptId,
            commandId: id, outboxId: acceptedOutbox, commandDigest: receipt.digest,
          });
          if (receipt.result.code === "committed") {
            const after = await resolveLateSource(db, scope, bound.source, ingress);
            if (after?.actor_id !== actor || (bound.smsIntake && !sameSmsOrigin(bound.smsIntake, after.sms_intake))) {
              throw new LateInfrastructureError("late source changed during persistence");
            }
          }
        },
      };
      return work(tx);
    });
  } };
}
