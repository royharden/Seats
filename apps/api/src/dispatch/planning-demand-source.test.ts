/** Scripted SQL transport through REAL demand ports/reader, restricted people,
 * canonical purpose machinery and private target attestation. These tests are
 * construction checks, not actual PostgreSQL/LOGIN/RLS/locks/runtime evidence. */
import assert from "node:assert/strict";
import test from "node:test";
import type { FastifyRequest } from "fastify";
import type { RouteDeps } from "../platform/session.ts";
import type { PublicationTx } from "../../../../packages/domain/dispatch/src/publication-sql.ts";
import { attestLocalSyntheticRuntime } from "../../../../packages/db/src/local-synthetic-runtime.ts";
import { bookedPickupDigest } from "../../../../packages/domain/demand/src/selected-request-data.ts";
import { createOriginalRequestPlanningDemandSource, PLANNING_CONFIRMED_REQUEST_SQL,
  PLANNING_DEMAND_CONTEXT_SQL, type PlanningDemandSourceOptions } from "./planning-demand-source.ts";
import { SELECTED_REQUEST_OPERATION_SQL, SELECTED_BOOKED_PLACE_SQL } from "./current-route-request-sql.ts";
import { CURRENT_DATABASE_CLOCK_SQL } from "./current-database-clock.ts";
import { RESTRICTED_RIDER_SQL } from "./rider-facts.ts";
import { MEMBER_SESSION_START_SQL, MEMBER_SESSION_FACTOR_SQL } from "../../../../packages/domain/auth/src/member-session-factor.ts";

// what_bug_this_catches: source bounds and final observed clocks within one
// millisecond were compared with Date.parse and lost actual PostgreSQL precision.
test("demand source preserves a valid microsecond clock and denies same-ms future source or final reversal",async()=>{
 const good=await fixture();good.state.now="2026-10-15T12:00:00.000900Z";assert.equal((await good.run()).ok,true);
 const future=await fixture();future.state.now="2026-10-15T12:00:00.000100Z";future.operation.effective_from="2026-10-15T12:00:00.000900Z";
 assert.equal((await future.run()).ok,false);
 const backward=await fixture();backward.state.now="2026-10-15T12:00:00.000900Z";
 backward.state.onQuery=sql=>{if(sql===CURRENT_DATABASE_CLOCK_SQL)backward.state.now="2026-10-15T12:00:00.000100Z";};
 assert.equal((await backward.run()).ok,false);
});

const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const tenant = id(1), occurrence = id(2), actor = id(3), user = id(4), session = id(5), requestId = id(6), rider = id(7), pickup = id(8);
const scope = { tenantId: tenant, occurrenceId: occurrence, inputVersion: "7" };
type Row = Record<string, unknown>;

async function fixture() {
  const state = { now: "2026-10-15T12:00:00.000Z", live: true, leader: true, isolation: "read committed",
    database: "seats_t6_planning_scratch_protocol", sourceReads: 0, dataReads: 0, authorityReads: 0, empty: false,
    memberFactor: "current" as "current" | "not-current" | "foreign-session" | "foreign-tenant" | "foreign-principal",
    onQuery: (_sql: string) => {}, queries: [] as { sql: string; args: readonly unknown[] }[] };
  const ctx = () => ({ context_tenant: tenant, context_actor: actor, isolation: state.isolation,
    actor_role: "seats_app", login_role: "seats_app", database_now: state.now });
  const booked = { tenantId: tenant, snapshotId: pickup, personId: actor, addressLine: "5 Fictional St, Unit 4",
    source: "entered" as const, sourceRevision: null };
  const selected: Row = { tenant_id: tenant, occurrence_id: occurrence, occurrence_revision: 3, current_occurrence_revision: 3,
    request_id: requestId, request_version: 5, requested_by: actor, pickup_snapshot_id: pickup, confirmation_phase: "in_window",
    received_at: "2026-10-15T10:00:00Z", direction: "outbound", intent: "required", state: "confirmed", required_from: null,
    rider_ids: [rider], active_rider_ids: [rider], answer_witness: null, snapshot_tenant_id: tenant, snapshot_id: pickup,
    person_id: actor, address_line: booked.addressLine, source: "entered", source_revision: null, input_version: 7,
    status: "scheduled", local_date: "2026-10-18", start_local: "11:00", fresh_answers_from: null, kind: "sunday" };
  const operation: Row = { tenant_id: tenant, request_id: requestId, request_version: 5, revision: "1", source_ref: "explicit-fictional-operation",
    qualification: "synthetic-fixture", effective_from: "2026-10-15T00:00:00Z", effective_to: "2026-10-20T00:00:00Z", revoked_at: null,
    speaker_flag: true, standing_review_valid_until: "2026-10-19T00:00:00Z" };
  const place: Row = { tenant_id: tenant, pickup_snapshot_id: pickup, revision: "1", source_ref: "explicit-fictional-geocode", qualification: "synthetic-fixture",
    effective_from: "2026-10-15T00:00:00Z", effective_to: "2026-10-20T00:00:00Z", revoked_at: null,
    snapshot_digest: bookedPickupDigest(booked), place_id: "booked-source-place", place_revision: 9, precision: "exact", confirmed_at: "2026-10-15T10:30:00Z",
    provider_result: { schema: "seats.booked-pickup-place.v1", selectedCandidateId: "chosen", geocode: {
      provider: "geoapify", product_version: "explicit-fictional-geocode-v1", coordinate_revision: 1, profile: "geocode", departure_bucket: null,
      generated_at: "2026-10-15T10:00:00Z", freshness_expires_at: "2026-10-20T00:00:00Z", storage_policy_id: "explicit-fictional-storage-v1",
      persistence_allowed: true, attribution: "Fictional protocol data", result: [{ candidateId: "chosen", matchKind: "address_point", houseNumber: "5",
        street: "Fictional St", locality: "Fictional Town", postcode: "00000", unit: "4", formatted: "Private provider text", lat: 40, lon: -75, confidence: 0.95 }] } } };
  const travel: Row = { person_id: rider, birth_date: "1990-01-01", sex: "male", car_seat_need: "none", profile_revision: 2,
    request_version: 5, input_version: 7, occurrence_revision: 3, occurrence_date: "2026-10-18", fact_revision: "1",
    source_ref: "explicit-fictional-person", qualification: "synthetic-fixture", bound_profile_revision: 2,
    effective_from: "2026-10-15T00:00:00Z", effective_to: "2026-10-20T00:00:00Z", revoked_at: null,
    restraint_state: "none", restraint_kind: null, restraint_supplied_by: null, seat_occupying_equipment: 0, travel_needs: [],
    household_id: id(9), household_revision: 1, has_household: true,
    household_link: { person_id: rider, household_id: id(9), joined_on: "2026-01-01", left_on: null } };
  const target = { database: state.database, databaseOid: "16389", systemIdentifier: "7697015834803978278", login: "seats_app" as const };
  const syntheticScope = { tenantId: tenant, fixtureRef: "explicit-fictional-fixture", authorityRef: "explicit-fictional-authority", sourceRevision: 1 };
  const identity = () => ({ database: state.database, oid: target.databaseOid, login: "seats_app", effective: "seats_app",
    address: "172.20.0.2", port: 5432, superuser: false, bypass: false, now_ms: Date.parse(state.now) });
  const probe = (row: Row) => ({ query: async () => ({ rows: [row] }) });
  const seal = await attestLocalSyntheticRuntime({ environment: "test", databaseURL: `postgres://seats_app:fictional@127.0.0.1:20228/${target.database}`,
    target, scope: syntheticScope, validFrom: "2026-10-15T00:00:00Z", validUntil: "2026-10-20T00:00:00Z",
    ownerProbe: probe({ ...identity(), login: "seats_t6_owner", effective: "seats_t6_owner", superuser: true, system_identifier: target.systemIdentifier }),
    applicationProbe: probe(identity()) });
  const tx: PublicationTx = Object.freeze({ async query<T extends Record<string, unknown>>(sql: string, args: readonly unknown[] = []) {
    state.queries.push({ sql, args: structuredClone(args) }); state.onQuery(sql); let rows: unknown[];
    if (sql.includes("seats_lock_current_authority")) { assert.deepEqual(args, [session, user]); rows = [{ locked: state.live }]; }
    // Existing canonical24 member-session DATA contract (same row shape as
    // bootstrap/driver-ack-runtime.fixture.ts). Test double for storage only:
    // exact original session/user/selected-tenant args and current live state
    // gate the single individual row; auth source and SQL are unchanged.
    else if (sql === MEMBER_SESSION_START_SQL) { assert.deepEqual(args, []); rows = [{ observed_at: state.now }]; }
    else if (sql === MEMBER_SESSION_FACTOR_SQL) {
      const gated = args.length === 3 && args[0] === session && args[1] === user && args[2] === tenant
        && state.live && state.memberFactor !== "not-current";
      rows = gated ? [{ session_id: state.memberFactor === "foreign-session" ? id(98) : session, user_id: user,
        tenant_id: state.memberFactor === "foreign-tenant" ? id(97) : tenant,
        principal_id: state.memberFactor === "foreign-principal" ? id(96) : actor,
        session_kind: "individual", companionship_id: null, factor_generation: null, verification_id: null,
        acting_occupant_id: null, credential_version: null, authority_revision: "a".repeat(64),
        observed_at: state.now, checked_at: state.now, valid_until: "2026-10-20T00:00:00Z",
        source_ref: "assisted24:member-session:individual:" + actor,
        actor_role: "seats_app", login_role: "seats_app", isolation: state.isolation }] : [];
    }
    else if (sql.startsWith("SELECT expires_at::text FROM identity_session")) rows = state.live ? [{ expires_at: "2026-10-20T00:00:00Z" }] : [];
    else if (sql.includes("FROM identity_session")) rows = state.live ? [{ id: session, user_id: user, expires_at: "2026-10-20T00:00:00Z" }] : [];
    else if (sql.includes("seats_authorize")) rows = [{ person_id: actor, tenant_id: tenant, capabilities: state.leader ? ["member", "super-leader"] : ["member"] }];
    else if (sql.includes("FROM membership m JOIN tenant_stream")) rows = [{ capabilities: state.leader ? ["member", "super-leader"] : ["member"], version: 7, membership_revision: "2" }];
    else if (sql.startsWith("SELECT occurrence_id::text FROM occurrence WHERE")) rows = [{ occurrence_id: occurrence }];
    else if (sql.includes("seats_set_context")) rows = [];
    else if (sql.includes("AS now_ms")) { state.sourceReads++; rows = [identity()]; }
    else if (sql === PLANNING_DEMAND_CONTEXT_SQL) rows = [ctx()];
    else if (sql === CURRENT_DATABASE_CLOCK_SQL) rows = [{ current_database_time: state.now }];
    else if (sql === PLANNING_CONFIRMED_REQUEST_SQL) { state.dataReads++; assert.deepEqual(args, [tenant, occurrence]); rows = state.empty ? [] : [{ ...selected, ...ctx() }]; }
    else if (sql === SELECTED_REQUEST_OPERATION_SQL) { assert.deepEqual(args, [tenant, requestId, 5]); rows = [{ ...operation, database_now: state.now }]; }
    else if (sql === SELECTED_BOOKED_PLACE_SQL) { assert.deepEqual(args, [tenant, pickup]); rows = [{ ...place, database_now: state.now }]; }
    else if (sql === RESTRICTED_RIDER_SQL) { assert.deepEqual(args, [tenant, occurrence, requestId, [rider], "outbound"]); rows = [{ ...travel, ...ctx() }]; }
    else if (sql.includes("FROM occurrence o JOIN tenant")) rows = [{ input_version: selected.input_version, revision: selected.current_occurrence_revision,
      local_date: selected.local_date, start_local: selected.start_local, status: selected.status, fresh_answers_from: null, timezone: "America/New_York", kind: "sunday" }];
    else if (sql.includes("SELECT r.request_id::text")) rows = [{ request_id: requestId, requested_by: actor, pickup_snapshot_id: pickup,
      confirmation_phase: selected.confirmation_phase, received_at: new Date(String(selected.received_at)), occurrence_revision: 3,
      leg: "outbound", state: selected.state, required_from: selected.required_from }];
    else if (sql.includes("FROM request_person p LEFT JOIN people_profile")) rows = [{ person_id: rider, subject_present: true, active: true }];
    else if (sql.includes("FROM request_answer WHERE")) rows = [];
    else if (sql.includes("FROM pickup_snapshot WHERE")) rows = [{ snapshot_id: pickup, person_id: actor, address_line: booked.addressLine, source: "entered", source_revision: null }];
    else throw new Error("Unexpected private scripted SQL");
    return structuredClone(rows) as T[];
  } });
  const originalRequest = { headers: { cookie: "fictional-original-request" } } as FastifyRequest;
  const auth = {
    async ward(actual: PublicationTx, original: FastifyRequest, ward: string) {
      assert.equal(actual, tx); assert.equal(original, originalRequest); assert.equal(ward, tenant); state.authorityReads++;
      return { ok: true, actor: { tenantId: tenant, actorId: actor, capabilities: ["member", "super-leader"] } };
    },
    async currentSession(actual: PublicationTx, original: FastifyRequest) {
      assert.equal(actual, tx); assert.equal(original, originalRequest); return state.live ? { userId: user, sessionId: session } : null;
    },
  } as unknown as RouteDeps["auth"];
  const options: PlanningDemandSourceOptions = { qualification: "synthetic-fixture", localSyntheticContext: seal, syntheticScope,
    personSources: new Map([[rider, { sourceRef: "explicit-fictional-person", revision: "1" }]]),
    requestSources: new Map([[requestId, { operation: { sourceRef: String(operation.source_ref), revision: "1", qualification: "synthetic-fixture" },
      place: { sourceRef: String(place.source_ref), revision: "1", qualification: "synthetic-fixture", productVersion: "explicit-fictional-geocode-v1",
        storagePolicyId: "explicit-fictional-storage-v1", coordinateRevision: 1 } }]]) };
  const make = (opts = options, boundTx = tx) => createOriginalRequestPlanningDemandSource(boundTx, { auth }, originalRequest, scope, opts);
  const reader = make();
  return { state, tx, selected, operation, place, travel, options, make, run: () => reader.confirmedLegsForMatching(scope, tx) };
}

test("real canonical confirmed reader returns original confirmed leg without plan/assignment synthesis", async () => {
  const h = await fixture(), result = await h.run();
  assert.equal(result.ok, true); if (!result.ok) return;
  assert.equal(result.snapshot.confirmedLegs.length, 1);
  const leg = result.snapshot.confirmedLegs[0]!;
  assert.equal(leg.legId, `${requestId}:outbound`); assert.equal(leg.speakerFlag, true);
  assert.deepEqual(leg.place, { placeId: "booked-source-place", revision: 9 });
  assert.equal(leg.members[0]!.inDriverHousehold, null);
  assert.equal("householdMembership" in leg.members[0]!, true);
  assert.doesNotMatch(JSON.stringify(result), /Fictional St|Private provider text|planId|assignmentId/);
  assert.ok(h.state.authorityReads > 2); assert.ok(h.state.sourceReads > 2);
});

test("canonical leader authority, original Tx and READ COMMITTED are mandatory", async () => {
  const noLeader = await fixture(); noLeader.state.leader = false;
  assert.equal((await noLeader.run()).ok, false); assert.equal(noLeader.state.dataReads, 0);
  const rr = await fixture(); rr.state.isolation = "repeatable read";
  assert.equal((await rr.run()).ok, false); assert.equal(rr.state.dataReads, 0);
  const cross = await fixture(), before = cross.state.queries.length;
  assert.equal((await cross.make().confirmedLegsForMatching(scope, Object.freeze({ query: cross.tx.query }))).ok, false);
  assert.equal(cross.state.queries.length, before);
});

test("mutable Tx, cloned seal, accepted label and absent demand never become success", async () => {
  const mutable = await fixture(), unsealed = { query: mutable.tx.query };
  assert.equal((await mutable.make(mutable.options, unsealed).confirmedLegsForMatching(scope, unsealed)).ok, false);
  for (const change of [{ localSyntheticContext: {} }, { qualification: "accepted-configuration" }]) {
    const h = await fixture(), opts = { ...h.options, ...change } as PlanningDemandSourceOptions;
    assert.equal((await h.make(opts).confirmedLegsForMatching(scope, h.tx)).ok, false); assert.equal(h.state.dataReads, 0);
  }
  const empty = await fixture(); empty.state.empty = true; assert.equal((await empty.run()).ok, false);
});

test("assigned or unmet storage stays unresolved rather than being relabelled confirmed", async () => {
  for (const state of ["assigned", "unmet"]) {
    const h = await fixture(); h.selected.state = state; assert.equal((await h.run()).ok, false);
    assert.equal(h.selected.state, state); assert.equal(h.state.queries.some(q => q.sql === RESTRICTED_RIDER_SQL), false);
  }
});

test("stored operation/source/version/review facts are mandatory and current", async () => {
  for (const mutate of [
    (h: Awaited<ReturnType<typeof fixture>>) => { h.operation.request_version = 4; },
    (h: Awaited<ReturnType<typeof fixture>>) => { h.operation.speaker_flag = null; },
    (h: Awaited<ReturnType<typeof fixture>>) => { h.operation.source_ref = "unselected-source"; },
    (h: Awaited<ReturnType<typeof fixture>>) => { h.selected.confirmation_phase = "standing"; h.operation.standing_review_valid_until = h.state.now; },
  ]) { const h = await fixture(); mutate(h); assert.equal((await h.run()).ok, false); }
});

test("booked snapshot, full party and strict geocode provenance cannot borrow unrelated facts", async () => {
  for (const mutate of [
    (h: Awaited<ReturnType<typeof fixture>>) => { h.place.snapshot_digest = "0".repeat(64); },
    (h: Awaited<ReturnType<typeof fixture>>) => { h.selected.active_rider_ids = [id(99)]; },
    (h: Awaited<ReturnType<typeof fixture>>) => { h.travel.bound_profile_revision = 1; },
    (h: Awaited<ReturnType<typeof fixture>>) => { h.place.provider_result = {}; },
  ]) { const h = await fixture(); mutate(h); assert.equal((await h.run()).ok, false); }
});

test("session, source and request mutation during actual awaited reads fail closed", async () => {
  for (const mutate of [
    (h: Awaited<ReturnType<typeof fixture>>) => { h.state.live = false; },
    (h: Awaited<ReturnType<typeof fixture>>) => { h.state.database = "seats_other_scratch_protocol"; },
    (h: Awaited<ReturnType<typeof fixture>>) => { h.selected.request_version = 6; },
    (h: Awaited<ReturnType<typeof fixture>>) => { h.travel.travel_needs = [{ code: "new-need", representable: false }]; },
  ]) {
    const h = await fixture(); let changed = false;
    h.state.onQuery = sql => { if (!changed && sql === SELECTED_REQUEST_OPERATION_SQL) { changed = true; mutate(h); } };
    assert.equal((await h.run()).ok, false);
  }
});

test("all original selected catalogs are captured before awaits, and fake callbacks are ignored", async () => {
  const h = await fixture(); let fake = 0;
  const options = { ...h.options, sourceRows: async () => { fake++; return []; }, speakerFlag: async () => true };
  const reader = h.make(options);
  h.options.requestSources.get(requestId)!.operation.sourceRef = "changed-after-construction";
  const result = await reader.confirmedLegsForMatching(scope, h.tx);
  assert.equal(result.ok, true); assert.equal(fake, 0);
});

test("actual Tx query identity is immutable and cannot be replaced during a source await", async () => {
  const h = await fixture(); let attempts = 0, forged = 0;
  h.state.onQuery = sql => {
    if (sql === SELECTED_REQUEST_OPERATION_SQL) {
      attempts++;
      assert.equal(Reflect.set(h.tx, "query", async () => { forged++; return []; }), false);
    }
  };
  assert.equal((await h.run()).ok, true); assert.ok(attempts > 0); assert.equal(forged, 0);
});

test("final source/clock expiry and unavailable schema release no source details", async () => {
  const expired = await fixture();
  expired.state.onQuery = sql => { if (sql === SELECTED_BOOKED_PLACE_SQL) expired.state.now = "2026-10-20T00:00:00Z"; };
  assert.equal((await expired.run()).ok, false);
  const missing = await fixture();
  missing.state.onQuery = sql => { if (sql === PLANNING_CONFIRMED_REQUEST_SQL) throw new Error("private schema and booked address diagnostic"); };
  const result = await missing.run();
  assert.equal(result.ok, false); assert.doesNotMatch(JSON.stringify(result), /private|address|schema/);
});

// what_bug_this_catches: the scripted canonical24 member-session witness must
// not let a foreign session/tenant/principal or a not-current source authorize.
test("member-session factor witness is gated: foreign or not-current source stays denied before demand data", async () => {
  for (const memberFactor of ["not-current", "foreign-session", "foreign-tenant", "foreign-principal"] as const) {
    const h = await fixture(); h.state.memberFactor = memberFactor;
    assert.equal((await h.run()).ok, false, memberFactor);
    assert.equal(h.state.queries.some(q => q.sql === MEMBER_SESSION_FACTOR_SQL), true, memberFactor);
    assert.equal(h.state.dataReads, 0, memberFactor);
  }
  const control = await fixture(); assert.equal((await control.run()).ok, true);
  assert.equal(control.state.queries.some(q => q.sql === MEMBER_SESSION_FACTOR_SQL
    && JSON.stringify(q.args) === JSON.stringify([session, user, tenant])), true);
});
