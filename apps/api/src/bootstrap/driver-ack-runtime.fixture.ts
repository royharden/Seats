/** Genuine session/AuthContext/current-purpose/domain/Tx; SDK HTTP and PG wire/storage ONLY are scripted. */
import assert from "node:assert/strict";
import Fastify from "fastify";
import type { Pool } from "pg";
import { createCanonicalSessionResolver } from "../platform/canonical-session.ts";
import { createAuthContext } from "../platform/session.ts";
import type { createAuth, SeatsAuth } from "./auth.ts";
import { createOriginalRequestDriverAckActions } from "./driver-ack-runtime.ts";
import { registerDriverAckRoutes } from "../routes/dispatch/driver-ack.ts";
import { scriptedDb, ids, scope, before } from "../../../../packages/domain/late/src/postgres.fixture.ts";
import type { DriverAckRecorded } from "../../../../packages/domain/dispatch/src/driver-ack.ts";
import { MEMBER_SESSION_START_SQL, MEMBER_SESSION_FACTOR_SQL } from "../../../../packages/domain/auth/src/member-session-factor.ts";
export { ids, scope, before };
export function ackFixture(direction: "outbound" | "return" = "outbound") {
  const base = scriptedDb();
  let version = 19, at: string | null = null, inserts = 0;
  let receipts: Record<string, { payload_digest: string; result: DriverAckRecorded }> = {};
  let hook: ((sql: string) => void | Promise<void>) | undefined;
  const state = { active: true, planRevision: 1, occurrenceRevision: 4, inputVersion: 7, now: before, expires: "2026-10-19T00:00:00Z",
    assignmentRequestVersion: 3, currentRequestVersion: 3, pickupSnapshotId: ids.otherAssignment, currentPickupSnapshotId: ids.otherAssignment,
    legIntent: "required", legState: "assigned", offerStatus: "confirmed", offerDriver: ids.actor, offerVehicle: ids.vehicle,
    routeDriverCommitment: ids.command, routeVehicleCommitment: ids.vehicle,
    offerDriverCommitment: ids.command, offerVehicleCommitment: ids.vehicle,
    assignedPeople: [ids.otherRequest] as string[], currentPeople: [ids.otherRequest] as string[], inactiveAssignedPeople: 0,
    memberFactorFault: "", lostCommit: false, anonymous: false, failTag: "", commandBegins: 0, commandCommits: 0, commandRollbacks: 0, discarded: 0 };
  const calls: { sql: string; args: readonly unknown[] }[] = [];
  // Only this external database transport is cast. No fake Tx/session/grant/AuthContext.
  const pool = { async connect() {
    const external = await base.pool.connect(); let command = false, committed = false;
    let saved = structuredClone({ version, at, inserts, receipts });
    return {
      release(error?: unknown) { if (error) state.discarded++; external.release(!!error); },
      async query(input: string | { text: string; values?: unknown[] }, supplied?: readonly unknown[]) {
        const sql = typeof input === "string" ? input : input.text, args = supplied ?? (typeof input === "string" ? [] : input.values ?? []);
        calls.push({ sql, args });
        if (sql.startsWith("BEGIN ISOLATION")) { command = true; state.commandBegins++; saved = structuredClone({ version, at, inserts, receipts }); }
        if (command && sql === "COMMIT") { committed = true; state.commandCommits++; if (state.lostCommit) throw Error("COMMIT reply lost"); }
        if (command && sql === "ROLLBACK") { state.commandRollbacks++; if (!committed) ({ version, at, inserts, receipts } = structuredClone(saved)); }
        await hook?.(sql);
        const tag = /\/\* ([\w:-]+) \*\//.exec(sql)?.[1];
        if (tag && tag === state.failTag) throw Error("synthetic storage unavailable");
        let rows: Record<string, unknown>[] | null = null;
        if (sql.includes("session:current")) rows = base.state.sourceCurrent && base.state.verifiedPhone
          && args[0] === ids.session && args[1] === ids.actor && args[2] === base.state.sessionToken
          ? [{ id: ids.session, user_id: ids.actor, expires_at: state.expires }] : [];
        // Exact existing canonical24 DATA contract, not a substitute grant/AuthContext.
        // offer-own is selected by the unchanged runtime/current-purpose caller;
        // this RPC has only original session, user and selected tenant parameters.
        if (sql === MEMBER_SESSION_START_SQL) {
          assert.deepEqual(args, []);
          rows = state.memberFactorFault === "missing-start" ? [] : [{ observed_at: state.now }];
        }
        if (sql === MEMBER_SESSION_FACTOR_SQL) {
          const selected = args.length === 3 && args[0] === ids.session && args[1] === ids.actor
            && args[2] === scope.tenantId && base.state.sourceCurrent && base.state.actor !== null;
          const row: Record<string, unknown> = {
            session_id: ids.session, user_id: ids.actor, tenant_id: scope.tenantId, principal_id: base.state.actor,
            session_kind: "individual", companionship_id: null, factor_generation: null, verification_id: null,
            acting_occupant_id: null, credential_version: null, authority_revision: "a".repeat(64),
            observed_at: state.now, checked_at: state.now, valid_until: state.expires,
            source_ref: "assisted24:member-session:individual:" + base.state.actor,
            actor_role: "seats_app", login_role: "seats_app", isolation: base.state.roleIsolation,
          };
          if (state.memberFactorFault === "malformed") delete row.authority_revision;
          if (state.memberFactorFault === "session") row.session_id = ids.otherRequest;
          if (state.memberFactorFault === "user") row.user_id = ids.otherRequest;
          if (state.memberFactorFault === "tenant") row.tenant_id = ids.otherRequest;
          if (state.memberFactorFault === "principal") row.principal_id = ids.otherRequest;
          rows = selected && state.memberFactorFault !== "missing-factor" ? [row] : [];
        }
        if (sql === "SELECT clock_timestamp()::text AS at") rows = [{ at: state.now }];
        if (sql.includes("FROM identity_session") && !sql.includes("session:current")) rows = base.state.sourceCurrent
          && Date.parse(state.now) < Date.parse(state.expires) ? [{ id: ids.session, user_id: ids.actor, expires_at: state.expires }] : [];
        if (sql.includes("FROM membership m")) rows = [{ capabilities: ["member"], version, membership_revision: "1" }];
        if (sql.includes("seats_authorize") && args[1] !== scope.tenantId) rows = [];
        if (tag === "driver-ack:isolation") rows = [{ isolation: "read committed" }];
        if (tag === "driver-ack:scope-lock") rows = args[0] === scope.tenantId && args[1] === scope.occurrenceId ? [{ occurrence_id: scope.occurrenceId }] : [];
        if (tag === "driver-ack:route-check") rows = state.active && args[4] === ids.actor ? [{ route_id: ids.offer }] : [];
        if (tag === "driver-ack:source") rows = state.active && args[0] === scope.tenantId && args[1] === scope.occurrenceId
          && args[2] === ids.assignment && args[3] === direction && args[4] === ids.actor ? [{ assignment_id: ids.assignment,
            direction, route_id: ids.offer, plan_id: ids.plan, driver_id: ids.actor, occurrence_revision: state.occurrenceRevision,
            input_version: state.inputVersion, plan_revision: state.planRevision, acknowledged_at: at,
            request_id: ids.request, assignment_request_version: state.assignmentRequestVersion, current_request_version: state.currentRequestVersion,
            pickup_snapshot_id: state.pickupSnapshotId, current_pickup_snapshot_id: state.currentPickupSnapshotId,
            request_intent: state.legIntent, request_state: state.legState, offer_id: ids.supply, offer_status: state.offerStatus,
            offer_driver_id: state.offerDriver, route_vehicle_id: ids.vehicle, offer_vehicle_id: state.offerVehicle,
            route_driver_commitment: state.routeDriverCommitment, route_vehicle_commitment: state.routeVehicleCommitment,
            offer_driver_commitment: state.offerDriverCommitment, offer_vehicle_commitment: state.offerVehicleCommitment,
            assigned_people: [...state.assignedPeople], current_people: [...state.currentPeople], inactive_assigned_people: state.inactiveAssignedPeople }] : [];
        if (tag === "driver-ack:receipt") rows = receipts[String(args[2])] ? [structuredClone(receipts[String(args[2])]!)] : [];
        if (tag === "driver-ack:insert") { assert.equal(at, null); at = before; inserts++; rows = [{ acknowledged_at: at }]; }
        if (tag === "driver-ack:advance") rows = args[1] === version ? [{ version: ++version }] : [];
        if (tag === "driver-ack:receipt-write") {
          receipts[String(args[2])] = { payload_digest: String(args[3]), result: JSON.parse(String(args[4])) as DriverAckRecorded };
          rows = [{ command_id: args[2] }];
        }
        return rows === null ? external.query(sql, args) : { rows };
      },
    };
  } } as unknown as Pool;
  const sdk = { options: { secret: "synthetic-test-secret", session: { deferSessionRefresh: true, cookieCache: { enabled: false } } }, api: {
    async getSession(input: { headers: Headers }) {
      assert.equal(input.headers.get("authorization"), null);
      return Response.json(state.anonymous || input.headers.get("cookie") !== "seats=original" ? null : {
        session: { id: ids.session, userId: ids.actor, token: "synthetic-original" }, user: { id: ids.actor },
      });
    },
  } } as unknown as ReturnType<typeof createAuth>;
  const resolver = createCanonicalSessionResolver({ pool, makeAuth: () => sdk });
  const auth = createAuthContext({ auth: sdk as SeatsAuth, resolver, publicOrigin: "https://seats.test", secret: "synthetic-test-secret" });
  const actions = createOriginalRequestDriverAckActions({ pool, auth }), app = Fastify(); registerDriverAckRoutes(app, actions);
  const headers = { host: "seats.test", origin: "https://seats.test", cookie: "seats=original", "x-seats-ward": ids.tenant,
    "x-seats-csrf": auth.csrfToken({ userId: ids.actor, sessionId: ids.session }) };
  const url = `/v1/dispatch/occurrences/${ids.occurrence}/assignments/${ids.assignment}/ack`;
  const body = () => ({ command_id: ids.command, tenant_context: ids.tenant, expected_version: 19,
    payload: { direction: direction as string, occurrence_revision: 4, input_version: 7, plan_revision: 1 } });
  const get = (extra: Record<string, string> = {}, target = `${url}?direction=${direction}`) => app.inject({ url: target, headers: { ...headers, ...extra } });
  const post = (input = body(), extra: Record<string, string> = {}, target = url) => app.inject({ method: "POST", url: target, headers: { ...headers, ...extra }, payload: input });
  // Reuse only the SDK/PG transport fixtures when exercising the real application root.
  const serverOptions = { pool, clock: { now: () => new Date(state.now) }, auth: sdk as SeatsAuth,
    sessionResolver: resolver, publicOrigin: "https://seats.test", requiredMigrations: [] as string[] };
  return { app, actions, auth, resolver, pool, base, state, headers, url, body, get, post, calls, serverOptions,
    acknowledgedAt: () => at, inserts: () => inserts, version: () => version, receipts: () => receipts,
    hook: (fn: typeof hook) => { hook = fn; } };
}
