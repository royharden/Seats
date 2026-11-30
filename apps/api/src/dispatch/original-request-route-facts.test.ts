/** Concrete canonical composition; SQL/session/target probes are scripted.
 * No PostgreSQL, held-lock agreement, runtime mount or journey is established. */
import test from "node:test";
import assert from "node:assert/strict";
import type { FastifyRequest } from "fastify";
import type { RouteDeps } from "../platform/session.ts";
import type { PublicationTx } from "../../../../packages/domain/dispatch/src/publication-sql.ts";
import { createOriginalRequestPublishedRouteFacts } from "./original-request-route-facts.ts";
import { wholeAssemblyFixture } from "./test-support/whole-assembly-fixture.ts";
import { memberSessionRows } from "../../../../packages/domain/auth/test/member-session-fake.ts";

const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
async function fixture() {
  const source = await wholeAssemblyFixture();
  const key = { tenantId: id(1), occurrenceId: id(2) }, actor = id(11), user = id(90), session = id(91);
  const original = { headers: { cookie: "scripted-original-credential" } } as FastifyRequest;
  let live = true, leader = true, authorityCalls = 0, forgedCalls = 0;
  // One transaction clock: clock_timestamp() never runs backwards, so the
  // member-session read reports at least the latest clock the binder returned.
  let databaseNow = "2026-10-15T12:00:00Z";
  const tx: PublicationTx = { async query<T extends Record<string, unknown>>(sql: string, params: readonly unknown[] = []) {
    let rows: unknown[] | undefined;
    const member = { principalId: actor, now: databaseNow, sessionExpiresAt: "2026-10-15T15:00:00Z", live };
    if (sql.startsWith("SELECT expires_at::text FROM identity_session")) rows = live ? [{ expires_at: "2026-10-15T15:00:00Z" }] : [];
    else if (sql.includes("seats_lock_current_authority")) { assert.deepEqual(params, [session, user]); rows = [{ locked: live }]; }
    else if (memberSessionRows(sql, params, member)) rows = memberSessionRows(sql, params, member);
    else if (sql.includes("FROM identity_session")) rows = live ? [{ id: session, user_id: user, expires_at: "2026-10-15T15:00:00Z" }] : [];
    else if (sql.includes("seats_authorize")) rows = [{ person_id: actor, tenant_id: key.tenantId, capabilities: leader ? ["member", "super-leader"] : ["member"] }];
    else if (sql.includes("FROM membership m JOIN tenant_stream")) rows = [{ capabilities: leader ? ["member", "super-leader"] : ["member"], version: 8, membership_revision: "2" }];
    else if (sql.startsWith("SELECT occurrence_id::text FROM occurrence WHERE")) { assert.deepEqual(params, [key.occurrenceId]); rows = [{ occurrence_id: key.occurrenceId }]; }
    else if (sql.includes("seats_set_context")) rows = [];
    if (rows) return structuredClone(rows) as T[];
    const result = await source.tx.query<T>(sql, params);
    const reported = result[0]?.current_database_time;
    if (typeof reported === "string" && Date.parse(reported) > Date.parse(databaseNow)) databaseNow = reported;
    return result;
  } };
  const auth = {
    async ward(actual: PublicationTx, request: FastifyRequest, tenant: string) {
      assert.equal(actual, tx); assert.equal(request, original); assert.equal(tenant, key.tenantId); authorityCalls++;
      return { ok: true, actor: { tenantId: tenant, actorId: actor, capabilities: ["member", "super-leader"] } };
    },
    async currentSession(actual: PublicationTx, request: FastifyRequest) {
      assert.equal(actual, tx); assert.equal(request, original); return live ? { userId: user, sessionId: session } : null;
    },
  } as unknown as RouteDeps["auth"];
  const forged = () => { forgedCalls++; throw new Error("Caller substitution must not run"); };
  // Extra callbacks model an accidental/malformed root object. Concrete producer
  // wiring ignores them, including nested worker/sourceRows callbacks.
  const options = { ...source.options, timingSource: { ...source.f.source.options },
    currentAuthority: forged, supplyRows: forged, parseSupply: forged, publicationRows: forged,
    context: { ...source.options.context, sourceRows: forged }, riders: { ...source.options.riders, sourceRows: forged },
    relationships: { ...source.options.relationships, sourceRows: forged },
    requests: { ...source.options.requests, sourceRows: forged,
      parsers: new Map([[id(8), { booked: forged, operation: forged, place: forged }]]),
      sourceBindings: new Map([[id(8), structuredClone(source.h.h.sourceBinding)]]) } };
  const read = createOriginalRequestPublishedRouteFacts({ auth }, original, key, options);
  return { source, tx, read, options, key, get authorityCalls() { return authorityCalls; }, get forgedCalls() { return forgedCalls; },
    set live(value: boolean) { live = value; }, set leader(value: boolean) { leader = value; } };
}

test("original request and same Tx bind the actual canonical parser, SQL families and full current route", async () => {
  const h = await fixture();
  const result = await h.read(h.tx, h.source.h.h.selection, h.source.h.route);
  assert.ok(result); assert.equal(result.input.offers[0]!.origin === "at_venue", false);
  assert.deepEqual(result.input.offers[0]!.origin, { placeId: "driver-end", revision: 2 });
  assert.equal(result.input.legs[0]!.place!.placeId, "recorded-stop");
  assert.equal(h.source.sourceReads, 6); assert.ok(h.authorityCalls > 1); assert.equal(h.forgedCalls, 0);
  assert.equal("allowed" in result, false); assert.equal("authority" in result, false);
});

test("cached ward metadata cannot substitute for the original session's actual current leader purpose", async () => {
  const h = await fixture(); h.leader = false;
  assert.equal(await h.read(h.tx, h.source.h.h.selection, h.source.h.route), null);
  assert.equal(h.source.sourceReads, 0); assert.equal(h.forgedCalls, 0);
});

test("another occurrence or a worker source cannot borrow this original producer factory", async () => {
  for (const change of [{ occurrenceId: id(99) }, { sourceOutboxId: id(98) }]) {
    const h = await fixture();
    assert.equal(await h.read(h.tx, { ...h.source.h.h.selection, ...change }, h.source.h.route), null);
    assert.equal(h.source.sourceReads, 0); assert.equal(h.forgedCalls, 0);
  }
});

test("credential revocation during real selected-source awaits holds the joined route", async () => {
  const h = await fixture(); h.source.onSource = () => { if (h.source.sourceReads === 3) h.live = false; };
  assert.equal(await h.read(h.tx, h.source.h.h.selection, h.source.h.route), null);
  assert.equal(h.source.sourceReads, 3); assert.equal(h.forgedCalls, 0);
});

test("captured provisioned source identity cannot be repinned through the options object", async () => {
  const h = await fixture(); h.options.timingSource.fixtureRef = "replacement";
  for (const row of h.source.rows.timing) row.fixture_ref = "replacement";
  assert.equal(await h.read(h.tx, h.source.h.h.selection, h.source.h.route), null);
});

test("request operation source bindings cannot be repinned after the concrete parser is captured", async () => {
  const h = await fixture();
  h.options.requests.sourceBindings.get(id(8))!.operation.sourceRef = "replacement";
  h.source.h.h.operation.source_ref = "replacement";
  assert.equal(await h.read(h.tx, h.source.h.h.selection, h.source.h.route), null);
  assert.equal(h.forgedCalls, 0);
});
