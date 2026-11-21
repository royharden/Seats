/** Test-only scripted SQL transport. It does NOT parse/execute PostgreSQL. */
import type { LatePool, LateSql, LateValidator, LatePublicationWriter, LateNotice, LateIngressContext } from "./postgres.ts";
import type { PublishedChangePolicy } from "./changes-postgres.ts";
export const ids = {
  tenant: "10000000-0000-4000-8000-000000000001", occurrence: "10000000-0000-4000-8000-000000000002",
  actor: "10000000-0000-4000-8000-000000000003", session: "10000000-0000-4000-8000-000000000004",
  offer: "10000000-0000-4000-8000-000000000005", request: "10000000-0000-4000-8000-000000000006",
  supply: "10000000-0000-4000-8000-000000000007", prompt: "10000000-0000-4000-8000-000000000008",
  assignment: "10000000-0000-4000-8000-000000000009", plan: "10000000-0000-4000-8000-000000000010",
  command: "10000000-0000-4000-8000-000000000011", vehicle: "10000000-0000-4000-8000-000000000012",
  otherAssignment: "10000000-0000-4000-8000-000000000013", otherRequest: "10000000-0000-4000-8000-000000000014",
};
export const before = "2026-10-15T17:14:59Z", cutoff = "2026-10-15T17:15:00Z";
export const scope = { tenantId: ids.tenant, occurrenceId: ids.occurrence };
export const source = { kind: "session" as const, key: ids.session,
  async current(db:LateSql,requested:typeof scope){
    const rows=await db.query<{actor_id:string}>("/* fixture:session-authority */ SELECT current_actor FROM scripted_canonical_session",[ids.session,requested.tenantId]);
    return rows.rows.length===1&&rows.rows[0]?.actor_id ? {tenantId:requested.tenantId,actorId:rows.rows[0].actor_id,sessionId:ids.session}:null;
  } };
export const input = { commandId: ids.command, offerId: ids.offer, promptId: ids.prompt,
  expectedOfferVersion: 3, expectedInputVersion: 7, expectedProgressVersion: 2,
  expectedOccurrenceRevision: 4, expectedTenantVersion: 19 };
export function notice(): LateNotice & { planId: string } {
  return { ...scope,recipientAudience:"driver",aboutPersonIds:[ids.otherRequest],displayedSubjectIds:[ids.otherRequest], occurrenceRevision: "4", planRevision: "1", recipientPersonId: ids.actor,
    contactRevision: "2", template: "assignment", templateVersion: "1", params: {}, logicalKey: "fixture-assignment",
    purpose: "assignment", expiresAt: null, locale: "en", consentRevision: "1", recipientAuthorityRevision: "1",
    assignmentIds: [ids.assignment], recipientKind: "member", planId: ids.plan };
}
export function scriptedDb() {
  const calls: { sql: string; args: readonly unknown[] }[] = [];
  let data = { receipts: {} as Record<string, { payload_digest: string; result: unknown }>,
    wins: 0, outboxes: [] as unknown[], acceptedEvents: [] as unknown[], held: [] as string[], revoked: [] as string[],
    cancelled: false, withdrawn: false, inputVersion: 7, tenantVersion: 19, offerStatus: "targeted" };
  let snapshot = structuredClone(data);
  let heldAssignments: string[] = [];
  const state = {
    sessionToken:"synthetic-original",verifiedPhone:true,roleIsolation:"read committed",
    actor: ids.actor as string | null, sourceCurrent: true, target: true, revision: 4, progress: "known",
    prompt: ids.prompt as string, promptOccurrence: ids.occurrence as string,
    failTag: "", rollbackFails: false, commitFails: false, clocks: [before, before],
    direction: "outbound" as "outbound" | "return", validatorAllowed: true,
    routeVerdict: "allow" as "allow" | "deny" | "missing_fact", otherPromisesUnchanged: true,
    changeVerdict: "allow" as "allow" | "deny" | "missing_fact", authorized: true,
    repairIds: [] as string[], pickupCalled: 0, publications: 0, releases: 0,
    windowPresent: true, noticeScopeValid: true,
    covered: false,
    originPrompt: ids.prompt as string | null,
    originReplyKind: "YES" as "YES" | "NO" | "RELEASE",
    originChangesDuringWork: false, originReads: 0,
    discarded: false,
    acceptedHistoryCalls: 0,
    ingressContextAllowed: true, ingressEstablished: 0, ingressMultipleRows: false,
    startsAt: "2026-10-15T18:00:00Z", acceptsBefore: cutoff,
    occurrenceKind: "one_off" as "sunday" | "one_off", canonicalClockPresent: true,
    clockPresent: true, clockRevision: null as number | null, clockInput: null as number | null, clockKind: "one_off" as "sunday" | "one_off",
    clockStartsAt: null as string | null, clockNow: before, clockZone: "America/New_York",
    opensAt: "2026-10-15T17:00:00Z" as string | null, canonicalWindow: true,
  };
  const rows = async (sql: string, args: readonly unknown[] = []): Promise<Record<string, unknown>[]> => {
    calls.push({ sql, args });
    if (sql.startsWith("BEGIN")) { snapshot = structuredClone(data); return []; }
    if (sql === "ROLLBACK") {
      if (state.rollbackFails) throw new Error("rollback transport failed"); data = structuredClone(snapshot); return [];
    }
    if (sql === "COMMIT") { if (state.commitFails) throw new Error("commit response lost"); return []; }
    const tag = /\/\* ([\w:-]+) \*\//.exec(sql)?.[1] ?? "";
    if (tag && tag === state.failTag) throw new Error(`fixture SQL fault ${tag}`);
    if(sql.includes("current_user AS actor"))return [{actor:"seats_app",login:"seats_app",isolation:state.roleIsolation}];
    if(sql.includes("seats_lock_entry_challenges"))return [{locked:true}];
    if(sql.includes("session:current"))return state.sourceCurrent&&state.verifiedPhone&&args[2]===state.sessionToken?[{id:ids.session,user_id:ids.actor,expires_at:"2026-10-19T00:00:00Z"}]:[];
    if(sql==="SELECT clock_timestamp()::text AS at")return [{at:before}];
    if(tag==="fixture:session-authority")return state.sourceCurrent&&state.actor?[{actor_id:state.actor}]:[];
    if(tag==="late:session-context")return [{tenant_id:ids.tenant,actor_id:state.actor}];
    if(tag==="late:source-clock")return [{received_at:before}];
    if(sql.includes("seats_lock_current_authority"))return [{locked:state.sourceCurrent}];
    if(sql.includes("FROM identity_session"))return state.sourceCurrent?[{id:ids.session,user_id:ids.actor,expires_at:"2026-10-19T00:00:00Z"}]:[];
    // Canonical24 member-session classification required by authorizeCurrentPurpose
    // (auth/src/member-session-factor.ts). Synthetic individual witness only, echoing
    // the requested session/user/tenant; revoked/absent actor yields no row (denied).
    if(sql.includes("FROM public.seats_read_member_session_factor("))return state.sourceCurrent&&state.actor
      &&args[0]===ids.session&&args[1]===ids.actor&&args[2]===ids.tenant?[{session_id:ids.session,user_id:ids.actor,
      tenant_id:ids.tenant,principal_id:state.actor,session_kind:"individual",companionship_id:null,factor_generation:null,
      verification_id:null,acting_occupant_id:null,credential_version:null,authority_revision:"f".repeat(64),
      observed_at:before,valid_until:"2026-10-19T00:00:00Z",source_ref:"assisted24:member-session:individual:"+state.actor,
      checked_at:before,actor_role:"seats_app",login_role:"seats_app",isolation:state.roleIsolation}]:[];
    if(sql.includes("seats_authorize"))return state.actor?[{person_id:state.actor,tenant_id:ids.tenant,capabilities:["member"]}]:[];
    if(sql.includes("FROM membership m"))return [{capabilities:["member"],version:data.tenantVersion,membership_revision:"1"}];
    if(sql.includes("SELECT occurrence_id::text"))return [{occurrence_id:ids.occurrence}];
    if (sql.includes("clock_timestamp()::text AS now")) return [{ now: state.clocks.length > 1 ? state.clocks.shift()! : state.clocks[0]! }];
    if (tag === "late:ingress") state.originReads++;
    if (["late:session", "late:ingress"].includes(tag)) {
      const origin = { actor_id: state.actor, received_at: before,
      ...(tag === "late:ingress" ? { sms_intake: { inboundId: String(args[0]), promptId: state.originPrompt,
        promptRevision: 9, receiverId: ids.vehicle,
        bodyDigest: (state.originChangesDuringWork && state.originReads > 1 ? "b" : "a").repeat(64), contactRevision: "2",
        occurrenceId: ids.occurrence, replyKind: state.originReplyKind } } : {}) };
      return state.actor ? (tag === "late:ingress" && state.ingressMultipleRows ? [origin, structuredClone(origin)] : [origin]) : [];
    }
    if (["late:session-current", "late:ingress-current"].includes(tag)) return state.sourceCurrent && state.actor ? [{ actor_id: state.actor }] : [];
    if (tag === "late:current-member") return state.sourceCurrent && state.actor ? [{ person_id: state.actor }] : [];
    if (tag === "late:occurrence" && !state.windowPresent) return [];
    if (["late:occurrence", "late-change:occurrence"].includes(tag)) return [{ input_version: data.inputVersion,
      progress_version: 2, revision: state.revision, tenant_version: data.tenantVersion,
      accepts_before: state.acceptsBefore, starts_at: state.startsAt }];
    if (tag === "late:canonical-clock") return state.canonicalClockPresent ? [{ kind: state.occurrenceKind,
      revision: state.revision, input_version: data.inputVersion, starts_at: state.startsAt,
      accepts_after: state.windowPresent && state.canonicalWindow ? state.opensAt : null,
      accepts_before: state.windowPresent && state.canonicalWindow ? state.acceptsBefore : null }] : [];
    if (tag === "late:request-locks") return [{ request_id: ids.request, leg: state.direction }];
    if (tag === "late:occurrence-clock") return state.clockPresent ? [{ occurrence_kind: state.clockKind,
      occurrence_revision: state.clockRevision ?? state.revision, input_version: state.clockInput ?? data.inputVersion,
      starts_at: state.clockStartsAt ?? state.startsAt, db_now: state.clockNow, timezone: state.clockZone,
      insertion_opens_at: state.windowPresent ? state.opensAt : null,
      insertion_closes_at: state.windowPresent ? state.acceptsBefore : null }] : [];
    if (tag === "late:offers") return [{ offer_id: ids.offer, request_id: ids.request, direction: state.direction,
      supply_offer_id: ids.supply, driver_id: ids.actor, vehicle_id: ids.vehicle, prompt_id: ids.prompt, prompt_revision: 9,
      version: 3, status: data.offerStatus, input_version: 7, progress_version: 2, occurrence_revision: 4,
      targeted_at: before, wait_until: cutoff, pickup_window: "13:00–13:10" }];
    if (tag === "late:progress") return [{ knowledge: state.progress, departed: true, route_origin: "remaining" }];
    if (tag === "late:winner") return state.covered ? [{ request_id: ids.request, offer_id: ids.supply,
      driver_id: ids.otherRequest, command_id: "" }] : [];
    if (tag === "late:prompts") return [{ tenant_id: ids.tenant, person_id: ids.actor, prompt_id: state.prompt,
      kind: "insertion", occurrence_id: state.promptOccurrence, occurrence_revision: state.revision,
      offer_id: ids.offer, offer_version: 3, input_version: data.inputVersion, progress_version: 2 }];
    if (["late:receipt", "late-change:receipt"].includes(tag)) {
      const receipt = data.receipts[String(args[2])]; return receipt ? [receipt] : [];
    }
    if (["late:receipt-write", "late-change:receipt-write"].includes(tag)) {
      if (data.receipts[String(args[2])]) return [];
      data.receipts[String(args[2])] = { payload_digest: String(args[3]), result: JSON.parse(String(args[4])) as unknown };
      return [{ command_id: args[2] }];
    }
    if (tag === "late:win") {
      if (args[5] !== ids.assignment || args[7] !== ids.actor || args[8] !== ids.vehicle || args[9] !== ids.plan) return [];
      data.wins++;
      return [{ assignment_id: args[5] }];
    }
    if (tag === "late:notice") data.outboxes.push(JSON.parse(String(args[3])) as unknown);
    if (tag === "late:accepted-event") data.acceptedEvents.push(JSON.parse(String(args[3])) as unknown);
    if (tag === "late:notice-plan") return [{ plan_id: ids.plan, plan_revision: 1, occurrence_revision: state.revision }];
    if(tag==="late:notice-subject-scope")return (args[3] as string[]).map(person_id=>({person_id,driver_person_id:ids.actor}));
    if (tag === "late:notice-scope") return state.noticeScopeValid ? (args[2] as string[]).map((assignment_id) => ({ assignment_id,
      tenant_id:ids.tenant,occurrence_id:ids.occurrence,route_id:ids.vehicle,plan_id:ids.plan,plan_revision:1,active:true })) : [];
    if (tag === "late:offer-state") data.offerStatus = String(args[3]);
    if (["late:advance", "late-change:advance"].includes(tag)) { data.inputVersion++; return [{ occurrence_id: ids.occurrence }]; }
    if (["late:tenant-advance", "late-change:tenant-advance"].includes(tag)) data.tenantVersion++;
    if (tag === "late-change:target-request") return state.target ? [{ request_id: ids.request }] : [];
    if (tag === "late-change:target-offer") return state.target ? [{ offer_id: ids.supply, driver_id: ids.actor, vehicle_id: ids.vehicle }] : [];
    if (tag === "late-change:assignments") return [
      { assignment_id: ids.assignment, route_id: "route", request_id: ids.request, direction: "outbound", driver_id: ids.actor, vehicle_id: ids.vehicle },
      { assignment_id: ids.otherAssignment, route_id: "route", request_id: ids.otherRequest, direction: "outbound", driver_id: ids.actor, vehicle_id: ids.vehicle },
    ];
    if (tag === "late-change:revoke") data.revoked.push(...args[1] as string[]);
    if (tag === "late-change:notice-links") { heldAssignments=[...args[2] as string[]]; return [{source_outbox_id:ids.prompt}]; }
    if (tag === "late-change:notice-origin") {
      const n=notice();return [{tenant_id:ids.tenant,occurrence_id:ids.occurrence,plan_id:ids.plan,outbox_id:ids.prompt,
        logical_key:n.logicalKey,recipient_person_id:ids.actor,contact_revision:n.contactRevision,consent_revision:n.consentRevision,
        recipient_authority_revision:n.recipientAuthorityRevision,template:n.template,template_version:n.templateVersion,locale:n.locale,
        purpose:n.purpose,params:n.params,expires_at:n.expiresAt,plan_revision:1,occurrence_revision:4,intent:"messaging.dispatch",
        payload:{...n,assignmentIds:heldAssignments,planId:ids.plan,outboxId:ids.prompt,eventType:"dispatch.publication_notice",
          messagingPurpose:"messaging.dispatch",permittedPersonIds:[ids.actor]}}];
    }
    if (tag === "late-change:notice-bindings") return heldAssignments.map(assignment_id=>({assignment_id,route_id:ids.vehicle,plan_id:ids.plan,plan_revision:1}));
    if (tag === "late-change:notice-assignment") return [{assignment_id:args[2]}];
    if (tag === "late-change:hold") data.held.push(...heldAssignments);
    if (tag === "late-change:cancel") { data.cancelled = true; return [{ request_id: ids.request }]; }
    if (tag === "late-change:withdraw") { data.withdrawn = true; return [{ offer_id: ids.supply }]; }
    if (tag === "member-session:source-start") return [{ observed_at: before }];
    return [];
  };
  const db: LateSql = { async query<T extends Record<string, unknown>>(sql: string, args?: readonly unknown[]) {
    return { rows: await rows(sql, args) as T[] };
  } };
  const pool: LatePool = { async connect() { return { ...db, release(destroy = false) { state.releases++; state.discarded ||= destroy; } }; } };
  const validator: LateValidator = { async check() {
    return { mayAcceptOwnInsertion: state.validatorAllowed, routeVerdict: state.routeVerdict,
      announcedUnchanged: state.otherPromisesUnchanged };
  } };
  const publication: LatePublicationWriter = { async insert() {
    state.publications++; return { assignmentId: ids.assignment, planId: ids.plan, notices: [notice()] };
  }, async recordAcceptedIntake() { state.acceptedHistoryCalls++; } };
  const changes: PublishedChangePolicy = {
    async authorize() { return state.authorized; },
    async validate(_tx, _scope, _actor, command) { return { verdict: state.changeVerdict, otherPromisesUnchanged: state.otherPromisesUnchanged,
      repairIds: state.repairIds, notices: [{ ...notice(), purpose: "cancellation", template: "cancellation",
        assignmentIds: state.changeVerdict === "allow" && command.kind !== "withdraw_offer"
          ? [ids.assignment, ...state.repairIds] : [ids.assignment, ids.otherAssignment] }] }; },
    async publishPickup() { state.pickupCalled++; return { supersededAssignmentIds: [ids.assignment], notices: [notice()] }; },
  };
  const ingress: LateIngressContext = { async establish() {
    state.ingressEstablished++; return state.ingressContextAllowed && state.actor
      ? { tenantId: ids.tenant, actorId: state.actor, receiverId: ids.vehicle } : null;
  } };
  return { pool, db, validator, publication, changes, ingress, state, calls, data: () => data };
}
