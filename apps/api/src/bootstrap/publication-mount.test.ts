import {databaseTimestampMicros} from "../../../../packages/shared/src/database-clock.ts";
/** Actual buildApp/AuthContext/canonical session/current-purpose composition.
 * Only the external SDK response and PostgreSQL transport/storage are scripted.
 * NOT actual PG/LOGIN/RLS/owner custody, browser or publication-write proof. */
import assert from "node:assert/strict";
import test from "node:test";
import { MEMBER_SESSION_FACTOR_SQL, MEMBER_SESSION_START_SQL } from "../../../../packages/domain/auth/src/member-session-factor.ts";
import type { Pool } from "pg";
import { authorizeCurrentPurpose } from "@seats/auth";
import type { Tx } from "@seats/db";
import { createCanonicalSessionResolver } from "../platform/canonical-session.ts";
import { CSRF_HEADER } from "../platform/session.ts";
import type { SeatsAuth } from "./auth.ts";
import { buildApp } from "./routes.ts";
import { assertLocalPublicationProbeTarget, bindLocalPublicationRuntime, createLocalPublicationRuntime,
  parseLocalPublicationSourceSelection, type LocalPublicationMount } from "./publication-runtime.ts";

const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const tenant = id(1), occurrence = id(2), actor = id(3), session = id(4), vehicle = id(5), offer = id(6);
const now = "2026-10-18T02:00:00.000Z";
const databaseURL = "postgresql://seats_app:synthetic-test-password@127.0.0.1:20228/seats_scratch_root_test";
const ownerDatabaseURL = "postgresql://seats_t6_owner:synthetic-test-password@127.0.0.1:20228/seats_scratch_root_test";
const selection = {
  schema: "seats.local-publication-source.v1",
  target: { database: "seats_scratch_root_test", databaseOid: "12345", systemIdentifier: "7654321", login: "seats_app" },
  scope: { tenantId: tenant, fixtureRef: "synthetic-root-test", authorityRef: "explicit-test-source", sourceRevision: 1 },
  occurrenceId: occurrence, validFrom: "2026-10-18T01:00:00.000Z", validUntil: "2026-10-18T03:00:00.000Z",
};

function transport(profile: "legacy-t6-owner-v1" | "controls-t8-owner-v1" = "legacy-t6-owner-v1") {
  const selectedOwner = profile === "controls-t8-owner-v1" ? "seats_t8_controls_owner" : "seats_t6_owner";
  const selectedPacket = profile === "controls-t8-owner-v1"
    ? { ...selection, schema: "seats.local-publication-source.v2", ownerProfile: profile } : selection;
  const selectedOwnerURL = ownerDatabaseURL.replace("seats_t6_owner", selectedOwner);
  const state = { leader: true, live: true, now, expires: "2026-10-19T00:00:00.000Z", appOid: "12345",
    ownerOid: "12345", systemIdentifier: "7654321", identityReads: 0, publicationReads: 0, sdkCalls: 0,
    ownerConnects: 0, ownerReleases: 0, appConnects: 0, appReleases: 0, revokeAfterPublication: false,
    timingReads: 0, custodyReads: 0, ownerLogin: selectedOwner, ownerEffective: selectedOwner,
    ownerSuperuser: true, appLogin: "seats_app", appEffective: "seats_app", appBypass: false,
    ownerFailure: false, applicationFailure: false, appConnectFailure: false };
  const calls: { sql: string; params: readonly unknown[]; role: "owner" | "app"; client: number }[] = [];
  const capabilities = () => state.leader ? ["member", "super-leader"] : ["member"];
  let nextClient = 0;
  const wire = (role: "owner" | "app") => {
    const client = ++nextClient;
    return { release() { if (role === "owner") state.ownerReleases++; else state.appReleases++; },
      async query(input: string | { text: string; values?: unknown[] }, supplied?: readonly unknown[]) {
        const sql = typeof input === "string" ? input : input.text;
        const params = supplied ?? (typeof input === "string" ? [] : input.values ?? []);
        calls.push({ sql, params, role, client });
        let rows: Record<string, unknown>[];
        if (sql.includes("current_database()")) {
          if ((role === "owner" && state.ownerFailure) || (role === "app" && state.applicationFailure)) throw new Error("private-probe-failure");
          state.identityReads++;
          rows = [{ database: selection.target.database, login: role === "owner" ? state.ownerLogin : state.appLogin,
            effective: role === "owner" ? state.ownerEffective : state.appEffective, oid: role === "owner" ? state.ownerOid : state.appOid,
            address: "172.19.0.2", port: 5432, superuser: role === "owner" ? state.ownerSuperuser : false, bypass: role === "app" ? state.appBypass : false,
            system_identifier: state.systemIdentifier, now_ms: (()=>{const v=databaseTimestampMicros(state.now);if(v===null)return "invalid";const a=v<0n?-v:v;return `${v<0n?"-":""}${a/1000n}.${String(a%1000n).padStart(3,"0")}`;})() }];
        } else if (role === "owner") throw new Error("Owner probe attempted nonidentity SQL");
        else if (sql.includes("current_user AS actor")) rows = [{ actor: "seats_app", login: "seats_app", isolation: "read committed" }];
        else if (sql.includes("seats_lock_entry_challenges") || sql.includes("seats_lock_current_authority")) rows = [{ locked: true }];
        else if (sql === MEMBER_SESSION_START_SQL) rows = [{ observed_at: state.now }];
        else if (sql === MEMBER_SESSION_FACTOR_SQL) {
          const observed = databaseTimestampMicros(state.now), expiry = databaseTimestampMicros(state.expires);
          rows = state.live && observed !== null && expiry !== null && observed < expiry
            && params.length === 3 && params[0] === session && params[1] === actor && params[2] === tenant ? [{
              session_id: session, user_id: actor, tenant_id: tenant, principal_id: actor,
              session_kind: "individual", companionship_id: null, factor_generation: null, verification_id: null,
              acting_occupant_id: null, credential_version: null, authority_revision: "a".repeat(64),
              source_ref: "assisted24:member-session:individual:" + actor,
              observed_at: state.now, checked_at: state.now, valid_until: state.expires,
              actor_role: state.appEffective, login_role: state.appLogin, isolation: "read committed",
            }] : [];
        }
        else if (sql.includes("session:current") || sql.includes("FROM identity_session")) rows = state.live && Date.parse(state.now) < Date.parse(state.expires)
          ? [{ id: session, user_id: actor, expires_at: state.expires }] : [];
        else if (sql === "SELECT clock_timestamp()::text AS at") rows = [{ at: state.now }];
        else if (sql.includes("seats_authorize")) rows = params[0] === actor && params[1] === tenant
          ? [{ person_id: actor, tenant_id: tenant, capabilities: capabilities() }] : [];
        else if (sql.includes("seats_set_context")) rows = [];
        else if (sql.includes("FROM membership m")) rows = [{ capabilities: capabilities(), version: 19, membership_revision: "1" }];
        else if (sql.includes("SELECT occurrence_id::text FROM occurrence")) rows = params[0] === occurrence ? [{ occurrence_id: occurrence }] : [];
        else if (sql.includes("AS tenant_id") && sql.includes("AS actor_id")) rows = [{ tenant_id: tenant, actor_id: actor, member: true }];
        else if (sql.includes("SELECT o.publication_revision")) {
          state.publicationReads++; rows = [{ publication_revision: 0, input_version: 7, plan_id: null, result: null }];
          if (state.revokeAfterPublication) state.live = false;
        } else if (sql.includes("supply:read-occurrence")) rows = [{ sunday: "2026-10-18", timezone: "UTC", input_version: 7 }];
        else if (sql.includes("supply:current-facts")) rows = [];
        else if (sql.includes("supply:version")) rows = [{ version: 19 }];
        else if (sql.includes("supply:own-offers")) rows = [];
        else if (sql.includes("supply:stored-fixture-timing")) { state.timingReads++; rows = []; }
        else if (sql.includes("supply-runtime:own-custody")) { state.custodyReads++; rows = [{ offer_id: offer }]; }
        else if (sql.includes("driver_commitment_id::text")) rows = [{ driver_commitment_id: id(7), vehicle_commitment_id: id(8), published: true }];
        else if (/^(BEGIN|SET TRANSACTION|COMMIT|ROLLBACK)\b/i.test(sql)) rows = [];
        else throw new Error(`Unexpected scripted SQL: ${sql}`);
        return { rows };
      } };
  };
  const pool = { async connect() { state.appConnects++; if(state.appConnectFailure)throw new Error("private-connect-failure"); return wire("app"); } } as unknown as Pool;
  const ownerPool = { async connect() { state.ownerConnects++; return wire("owner"); } } as unknown as Pool;
  const sdk = { options: { secret: "synthetic-publication-root-secret-2026", session: { deferSessionRefresh: true, cookieCache: { enabled: false } } },
    api: { async getSession(input: { headers: Headers; method: string; asResponse: boolean }) {
      state.sdkCalls++; assert.equal(input.headers.get("authorization"), null); assert.equal(input.method, "GET"); assert.equal(input.asResponse, true);
      return Response.json(input.headers.get("cookie") === "seats=original"
        ? { session: { id: session, userId: actor, token: "synthetic-original" }, user: { id: actor } } : null,
      { headers: { "set-cookie": "discarded-cookie=private" } });
    } },
  } as unknown as SeatsAuth;
  const resolver = createCanonicalSessionResolver({ pool, makeAuth: () => sdk });
  const runtime = () => createLocalPublicationRuntime({ pool, ownerPool, environment: "test", databaseURL, ownerDatabaseURL: selectedOwnerURL, selectionJSON: JSON.stringify(selectedPacket) });
  const options = { pool, clock: { now: () => new Date(now) }, auth: sdk, sessionResolver: resolver, publicOrigin: "https://seats.test", requiredMigrations: [] };
  return { state, calls, pool, ownerPool, sdk, resolver, runtime, options };
}

async function root(withSource = true) {
  const f = transport(), mount = withSource ? await f.runtime() : undefined;
  const app = await buildApp({ ...f.options, ...(mount ? { publication: mount } : {}) });
  await app.ready();
  const headers = { host: "seats.test", cookie: "seats=original", "x-seats-ward": tenant };
  return { ...f, mount, app, headers };
}

test("actual root attests the same application pool, mounts supply in isolation and preserves existing routes/raw-auth denial", async t => {
  // what_bug_this_catches: standalone supply tests pass while root omits the
  // source factory, mounts it on another pool or overwrites root error policy.
  const f = await root(); t.after(() => f.app.close());
  assert.equal(f.state.ownerConnects, 1); assert.equal(f.state.ownerReleases, 1); assert.equal(f.state.appReleases, 1);
  assert.equal(f.state.identityReads, 2);
  for (const [method, url] of [["POST", "/v1/supply/offers"], ["POST", "/v1/supply/offers/:offerId/withdraw"],
    ["GET", "/v1/supply/self"], ["GET", "/v1/dispatch/occurrences/:occurrenceId"],
    ["GET", "/v1/dispatch/occurrences/:occurrenceId/driver-plan"], ["POST", "/v1/demand/requests"],
    ["GET", "/v1/demand/occurrences"], ["POST", "/v1/auth/sign-out"],
    ["GET", "/v1/late/occurrences/:occurrenceId/assignments/:assignmentId/progress"]] as const) assert.ok(f.app.hasRoute({ method, url }), url);
  assert.equal(f.app.hasRoute({ method: "POST", url: "/v1/dispatch/occurrences/:occurrenceId/prepare" }), false, "partial root must not pretend publication writes are composed");
  const raw = await f.app.inject("/v1/auth/get-session"); assert.equal(raw.statusCode, 403); assert.equal(f.state.sdkCalls, 0);
  assert.equal(raw.headers["set-cookie"], undefined);
  const csrf = await f.app.inject({ url: "/v1/auth/csrf", headers: f.headers });
  assert.equal(csrf.statusCode, 200);
  const parserHeaders = { ...f.headers, origin: "https://seats.test", [CSRF_HEADER]: csrf.json().csrfToken, "content-type": "application/json" };
  const rootError = await f.app.inject({ method: "POST", url: "/v1/commands", headers: parserHeaders, payload: "{" });
  assert.equal(rootError.statusCode, 422); assert.deepEqual(rootError.json(), { error: "invalid_request" });
  const supplyError = await f.app.inject({ method: "POST", url: "/v1/supply/offers", headers: parserHeaders, payload: "{" });
  assert.equal(supplyError.statusCode, 422); assert.deepEqual(supplyError.json(), { family: "invalid_request" });
});

test("mounted dispatch no-plan read uses actual AuthContext/current-purpose and original PG client", async t => {
  const f = await root(); t.after(() => f.app.close());
  const response = await f.app.inject({ url: `/v1/dispatch/occurrences/${occurrence}`, headers: f.headers });
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(response.json(), { publication: { kind: "no_plan", inputVersion: "7", planRevision: "0" }, tenantVersion: "19" });
  assert.equal(response.headers["cache-control"], "no-store"); assert.equal(response.headers["set-cookie"], undefined);
  const read = f.calls.find(c => c.sql.includes("SELECT o.publication_revision")); assert.ok(read);
  assert.ok(f.calls.some(c => c.client === read.client && c.sql.includes("seats_lock_current_authority")));
  assert.ok(f.calls.some(c => c.client === read.client && c.sql.includes("seats_lock_entry_challenges")));
  const factorReads = f.calls.filter(c => c.sql === MEMBER_SESSION_FACTOR_SQL);
  assert.ok(factorReads.length > 0);
  for (const call of factorReads) {
    assert.equal(call.client, read.client);
    assert.equal(call.role, "app");
    assert.deepEqual(call.params, [session, actor, tenant]);
  }
  assert.ok(f.calls.some(c => c.client === read.client && c.sql === MEMBER_SESSION_START_SQL));
  assert.equal(f.state.ownerConnects, 1, "request never retains or reopens owner probe");
  assert.doesNotMatch(response.body, /synthetic-original|token|cookie|password/);
});

test("source mount uses canonical own-offer purpose and rejects expired actual target before source SQL", async t => {
  const f = await root(); t.after(() => f.app.close());
  assert.ok(f.mount);
  const wire = await f.pool.connect(); t.after(() => wire.release());
  const tx: Tx = { async query<T extends Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]> {
    return (await wire.query(sql, params ? [...params] : undefined)).rows as T[];
  } };
  const admitted = await authorizeCurrentPurpose(tx, { userId: actor, sessionId: session }, { tenantId: tenant, purpose: "offer-own", occurrenceId: occurrence });
  assert.ok(admitted.ok);
  const factory = bindLocalPublicationRuntime(f.mount, f.pool);
  const ports = await factory(Object.freeze({ tx, session: Object.freeze({ userId: actor, sessionId: session }), actor: admitted.actor, purpose: admitted.grant }));
  assert.equal(await ports.publicationCustody(tx, { tenantId: tenant, occurrenceId: occurrence, offerId: offer, driverCommitmentId: id(7), vehicleCommitmentId: id(8) }), "published");
  assert.equal(f.state.custodyReads, 1);
  f.state.now = selection.validUntil;
  assert.equal(await ports.timing(tx, { tenantId: tenant, occurrenceId: occurrence, occurrenceRevision: 1, inputVersion: 7, driverId: actor,
    vehicleId: vehicle, legs: ["outbound"], startPoint: "Synthetic source", earliestLeave: "08:00" }), null);
  assert.equal(f.state.timingReads, 0);
  assert.equal(await ports.publicationCustody(tx, { tenantId: tenant, occurrenceId: occurrence, offerId: offer, driverCommitmentId: id(7), vehicleCommitmentId: id(8) }), "unavailable");
  assert.equal(f.state.custodyReads, 1);
});

for (const scenario of ["anonymous", "bearer-only", "member", "foreign-ward", "revoked-after-read"] as const) {
  test(`actual mounted dispatch read denies ${scenario} without disclosure`, async t => {
    const f = await root(); t.after(() => f.app.close());
    const headers: Record<string, string> = { ...f.headers };
    if (scenario === "anonymous" || scenario === "bearer-only") headers.cookie = "";
    if (scenario === "bearer-only") headers.authorization = "Bearer synthetic-original";
    if (scenario === "member") f.state.leader = false;
    if (scenario === "foreign-ward") headers["x-seats-ward"] = id(99);
    if (scenario === "revoked-after-read") f.state.revokeAfterPublication = true;
    const response = await f.app.inject({ url: `/v1/dispatch/occurrences/${occurrence}`, headers });
    assert.equal(response.statusCode, 403, response.body); assert.deepEqual(response.json(), { family: "forbidden" });
    assert.equal(f.state.publicationReads, scenario === "revoked-after-read" ? 1 : 0);
    assert.equal(response.headers["cache-control"], "no-store"); assert.equal(response.headers["set-cookie"], undefined);
  });
}

test("omitted packet keeps supply unavailable while genuine dispatch read remains mounted", async t => {
  const f = await root(false); t.after(() => f.app.close());
  assert.equal(f.app.hasRoute({ method: "POST", url: "/v1/supply/offers" }), false);
  assert.ok(f.app.hasRoute({ method: "GET", url: "/v1/dispatch/occurrences/:occurrenceId" }));
  assert.equal(f.state.ownerConnects, 0); assert.equal(f.state.identityReads, 0);
});

test("copied/serialized mounts and another actual pool cannot become mounted source authority", async () => {
  const f = transport(), mount = await f.runtime();
  for (const copy of [structuredClone(mount), JSON.parse(JSON.stringify(mount)), {}] as LocalPublicationMount[])
    assert.throws(() => bindLocalPublicationRuntime(copy, f.pool), /unavailable/);
  assert.throws(() => bindLocalPublicationRuntime(mount, transport().pool), /unavailable/);
  await assert.rejects(buildApp({ ...f.options, publication: structuredClone(mount) }), /unavailable/);
});

for (const fault of ["owner-oid", "app-oid", "cluster", "expired"] as const) {
  test(`actual canonical attestation rejects scripted ${fault} and releases both probes`, async () => {
    const f = transport();
    if (fault === "owner-oid") f.state.ownerOid = "99999";
    if (fault === "app-oid") f.state.appOid = "99999";
    if (fault === "cluster") f.state.systemIdentifier = "99999";
    if (fault === "expired") f.state.now = selection.validUntil;
    await assert.rejects(f.runtime(), /unavailable/);
    assert.equal(f.state.ownerReleases, 1); assert.equal(f.state.appReleases, 1);
    assert.equal(f.state.publicationReads, 0);
  });
}

test("explicit source loader rejects extra credential/default/authority fields and probe-target mismatches", () => {
  for (const packet of [{ ...selection, readyBeforeMs: 0 }, { ...selection, permission: true },
    { ...selection, target: { ...selection.target, password: "not-a-valid-packet" } },
    { ...selection, scope: { ...selection.scope, sourceRevision: 0 } },
    { ...selection, validUntil: selection.validFrom }]) assert.throws(() => parseLocalPublicationSourceSelection(JSON.stringify(packet)), /unavailable/);
  const parsed = parseLocalPublicationSourceSelection(JSON.stringify(selection));
  assert.ok(Object.isFrozen(parsed)); assert.ok(Object.isFrozen(parsed.scope)); assert.ok(Object.isFrozen(parsed.target));
  for (const wrong of [ownerDatabaseURL.replace("20228", "20229"), ownerDatabaseURL.replace("127.0.0.1", "example.test"),
    ownerDatabaseURL.replace("seats_t6_owner", "seats_app"), ownerDatabaseURL + "?sslmode=disable"])
    assert.throws(() => assertLocalPublicationProbeTarget(databaseURL, wrong, parsed), /unavailable/);
});

test("V2 explicitly selects supported controls profile while V1 remains exactly legacy T6", () => {
  // what_bug_this_catches: a new privileged role is inferred from a URL/login
  // label or silently falls back when the server packet has no owner profile.
  const controls = { ...selection, schema: "seats.local-publication-source.v2", ownerProfile: "controls-t8-owner-v1" };
  const parsed = parseLocalPublicationSourceSelection(JSON.stringify(controls));
  assert.equal(parsed.ownerProfile, "controls-t8-owner-v1");
  assert.doesNotThrow(() => assertLocalPublicationProbeTarget(databaseURL,
    ownerDatabaseURL.replace("seats_t6_owner", "seats_t8_controls_owner"), parsed));
  assert.throws(() => assertLocalPublicationProbeTarget(databaseURL, ownerDatabaseURL, parsed), /unavailable/);
  const legacy = parseLocalPublicationSourceSelection(JSON.stringify(selection));
  assert.equal(legacy.ownerProfile, "legacy-t6-owner-v1");
  assert.throws(() => assertLocalPublicationProbeTarget(databaseURL,
    ownerDatabaseURL.replace("seats_t6_owner", "seats_t8_controls_owner"), legacy), /unavailable/);
  for(const packet of [{...selection,schema:"seats.local-publication-source.v2"},
    {...controls,ownerProfile:"seats_t8_controls_owner"},{...controls,ownerProfile:"*"},
    {...controls,ownerProfile:null},{...selection,ownerProfile:"controls-t8-owner-v1"},
    {...controls,target:{...selection.target,login:"seats_worker"}},
    {...controls,sourceAdmission:{accepted:true}},
    {...controls,scope:{...selection.scope,authorityRef:""}}])
    assert.throws(() => parseLocalPublicationSourceSelection(JSON.stringify(packet)), /unavailable/);
});

test("explicit controls profile mounts only its genuine same-pool seal without publication writes", async t => {
  const f=transport("controls-t8-owner-v1"),mount=await f.runtime();
  const app=await buildApp({...f.options,publication:mount});t.after(()=>app.close());await app.ready();
  assert.ok(app.hasRoute({method:"GET",url:"/v1/supply/self"}));
  assert.equal(app.hasRoute({method:"POST",url:"/v1/dispatch/occurrences/:occurrenceId/prepare"}),false);
  assert.equal(app.hasRoute({method:"POST",url:"/v1/dispatch/occurrences/:occurrenceId/publish"}),false);
  assert.equal(f.state.ownerConnects,1);assert.equal(f.state.ownerReleases,1);assert.equal(f.state.appReleases,1);
  assert.ok(f.calls.filter(c=>c.sql.includes("current_database()")).every(c=>c.sql.includes("rolcanlogin")));
  assert.equal(typeof bindLocalPublicationRuntime(mount,f.pool),"function");
  for(const forged of [structuredClone(mount),JSON.parse(JSON.stringify(mount)),{ownerProfile:"controls-t8-owner-v1"}] as LocalPublicationMount[])
    assert.throws(()=>bindLocalPublicationRuntime(forged,f.pool),/unavailable/);
  assert.throws(()=>bindLocalPublicationRuntime(mount,transport("controls-t8-owner-v1").pool),/unavailable/);
});

for(const fault of ["owner-login","owner-effective","owner-superuser","app-login","app-effective","app-bypass","owner-query","app-query","app-connect"] as const) {
  test(`controls profile refuses actual ${fault} mismatch/failure and releases acquired clients`,async()=>{
    const f=transport("controls-t8-owner-v1");
    if(fault==="owner-login")f.state.ownerLogin="seats_t6_owner";
    if(fault==="owner-effective")f.state.ownerEffective="seats_t6_owner";
    if(fault==="owner-superuser")f.state.ownerSuperuser=false;
    if(fault==="app-login")f.state.appLogin="seats_worker";
    if(fault==="app-effective")f.state.appEffective="seats_t8_controls_owner";
    if(fault==="app-bypass")f.state.appBypass=true;
    if(fault==="owner-query")f.state.ownerFailure=true;
    if(fault==="app-query")f.state.applicationFailure=true;
    if(fault==="app-connect")f.state.appConnectFailure=true;
    await assert.rejects(f.runtime(),{message:"Local publication source unavailable."});
    assert.equal(f.state.ownerReleases,1);assert.equal(f.state.appReleases,fault==="app-connect"?0:1);
    assert.equal(f.state.publicationReads,0);
  });
}

test("runtime captures original application pool connect method and receiver before owner await",async()=>{
  // what_bug_this_catches: owner connect swaps pool.connect before app probe,
  // making a seal for a different pool than the one receiving mounted routes.
  const f=transport("controls-t8-owner-v1"),originalAppConnect=f.pool.connect.bind(f.pool),originalOwnerConnect=f.ownerPool.connect.bind(f.ownerPool);
  const selected={...selection,schema:"seats.local-publication-source.v2",ownerProfile:"controls-t8-owner-v1"};
  let calls=0;
  Object.defineProperty(f.pool,"connect",{configurable:true,value:async function(this:Pool){
    assert.equal(this,f.pool);calls++;return originalAppConnect();
  }});
  Object.defineProperty(f.ownerPool,"connect",{configurable:true,value:async function(this:Pool){
    assert.equal(this,f.ownerPool);
    Object.defineProperty(f.pool,"connect",{value:async()=>{throw new Error("swapped pool must not be probed");}});
    await Promise.resolve();return originalOwnerConnect();
  }});
  const input={pool:f.pool,ownerPool:f.ownerPool,environment:"test" as const,databaseURL,
    ownerDatabaseURL:ownerDatabaseURL.replace("seats_t6_owner","seats_t8_controls_owner"),selectionJSON:JSON.stringify(selected)};
  const pending=createLocalPublicationRuntime(input);
  input.pool=transport().pool;input.selectionJSON=JSON.stringify({...selected,scope:{...selection.scope,sourceRevision:99}});
  const mount=await pending;
  assert.equal(calls,1);assert.equal(typeof bindLocalPublicationRuntime(mount,f.pool),"function");
  assert.throws(()=>bindLocalPublicationRuntime(mount,input.pool),/unavailable/);
  assert.equal(f.state.ownerReleases,1);assert.equal(f.state.appReleases,1);
});

test("production and incomplete controls selection refuse before opening any probe",async()=>{
  const f=transport("controls-t8-owner-v1");
  const selected={...selection,schema:"seats.local-publication-source.v2",ownerProfile:"controls-t8-owner-v1"};
  const input={pool:f.pool,ownerPool:f.ownerPool,environment:"production" as const,databaseURL,
    ownerDatabaseURL:ownerDatabaseURL.replace("seats_t6_owner","seats_t8_controls_owner"),selectionJSON:JSON.stringify(selected)};
  await assert.rejects(createLocalPublicationRuntime(input),/unavailable/);
  await assert.rejects(createLocalPublicationRuntime({...input,environment:"test",selectionJSON:JSON.stringify({
    schema:selected.schema,ownerProfile:selected.ownerProfile,target:selected.target,occurrenceId:selected.occurrenceId,
    validFrom:selected.validFrom,validUntil:selected.validUntil})}),/unavailable/);
  assert.equal(f.state.ownerConnects,0);assert.equal(f.state.appConnects,0);
});

test("actual root preserves microsecond selected start/equality/expiry with exact PG numeric transport",async()=>{
 const f=transport(),run=(from:string,to:string)=>createLocalPublicationRuntime({pool:f.pool,ownerPool:f.ownerPool,environment:"test",databaseURL,ownerDatabaseURL,
  selectionJSON:JSON.stringify({...selection,validFrom:from,validUntil:to})});
 f.state.now="2026-10-18T02:00:00.000500Z";
 await assert.rejects(run("2026-10-18T02:00:00.000999Z","2026-10-18T02:00:00.002001Z"));
 const from="2026-10-18T02:00:00.000500Z",to="2026-10-18T02:00:00.000999Z";
 assert.equal(parseLocalPublicationSourceSelection(JSON.stringify({...selection,validFrom:from,validUntil:to})).validFrom,from);
 assert.ok(await run(from,to));
 f.state.now=to;await assert.rejects(run(from,to));
 for(const validFrom of ["2026-02-30T00:00:00Z","2026-10-18T02:00:00.0000001Z","2026-10-18T02:00:00+24:00"])
  assert.throws(()=>parseLocalPublicationSourceSelection(JSON.stringify({...selection,validFrom,validUntil:"2026-10-19T00:00:00Z"})));
});
