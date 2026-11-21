// PLACEHOLDER: synthetic SQL-response recorder, not PostgreSQL/RLS or transaction evidence.
import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "pg";
import { canonicalDigest, fixedClock, type AuthorizedContext, type CommandEnvelope, type CommandResult } from "@seats/shared";
import { applyFoundationCommand, parseMarkerPayload } from "../src/index.ts";
import { buildServer } from "../../../../apps/api/src/bootstrap/server.ts";
import type { SeatsAuth } from "../../../../apps/api/src/bootstrap/auth.ts";
import type { CanonicalSessionResolver } from "../../../../apps/api/src/platform/canonical-session.ts";

const TENANT = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const ACTOR = "33333333-3333-4333-8333-333333333333";
const COMMAND = "44444444-4444-4444-8444-444444444444";
const MARKER = "55555555-5555-4555-8555-555555555555";
const ORIGIN = "http://127.0.0.1:3200";
const clock = fixedClock("2026-10-14T16:00:00Z");
const actor: AuthorizedContext = { actorId: ACTOR, tenantId: TENANT, capabilities: ["member"] };
const fresh = { label: "Synthetic marker", intent: "foundation.marker" };
const legacy = { marker_id: MARKER, ...fresh };
const envelope = (payload: unknown): CommandEnvelope => ({ command_id: COMMAND, tenant_context: TENANT, expected_version: 0, payload });

function fixture(recorded?: unknown, recordedTenant = TENANT) {
  const calls: { sql: string; params: readonly unknown[] }[] = [];
  const receipts = new Map<string, { payload_digest: string; result: CommandResult }>();
  // Synthetic UUID-column case semantics only; not a PostgreSQL observation.
  const key = (tenant: unknown, who: unknown, command: unknown) => JSON.stringify([
    typeof tenant === "string" ? tenant.toLowerCase() : tenant, who, command,
  ]);
  if (recorded) receipts.set(key(recordedTenant, ACTOR, COMMAND), {
    payload_digest: canonicalDigest(recorded),
    result: { family: "committed", commandId: COMMAND, committedVersion: 1, outboxId: OTHER },
  });
  const tx = {
    async query<T extends Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
      calls.push({ sql, params });
      let rows: Record<string, unknown>[] = [];
      if (/SELECT payload_digest, result/.test(sql)) {
        const found = receipts.get(key(params[0], params[1], params[2]));
        if (found) rows = [found];
      } else if (/UPDATE tenant_stream/.test(sql)) rows = [{ version: 1 }];
      else if (/INSERT INTO command_receipt/.test(sql)) {
        receipts.set(key(params[0], params[1], params[2]), { payload_digest: params[3] as string, result: JSON.parse(params[4] as string) });
        rows = [{ command_id: params[2] }];
      } else if (/seats_authorize/.test(sql) && params[0] === ACTOR && params[1] === TENANT) {
        rows = [{ person_id: ACTOR, tenant_id: TENANT, capabilities: ["member"] }];
      }
      return rows as T[];
    },
  };
  const writes = () => calls.filter((c) => /UPDATE tenant_stream|INSERT INTO/.test(c.sql));
  // Production withTransaction/asTx use this adapter; no socket or SQL engine exists.
  const pool = { connect: async () => ({ query: async (sql: string, params?: readonly unknown[]) => ({ rows: await tx.query(sql, params) }), release() {} }) } as unknown as Pool;
  return { tx, pool, calls, writes };
}

async function route(recorded?: unknown) {
  const f = fixture(recorded);
  const auth = { options: { secret: "synthetic-marker-replay-secret" } } as unknown as SeatsAuth;
  // EXPLICIT SYNTHETIC resolver + SQL recorder; no actual PG/SDK/current mutex proof.
  const sessionResolver: CanonicalSessionResolver = {
    resolve: async headers => headers.get("cookie") === "synthetic=session" ? { userId: ACTOR, sessionId: COMMAND } : null,
    current: async (_tx, captured) => captured,
  };
  const app = await buildServer({ pool: f.pool, clock, auth, sessionResolver, publicOrigin: ORIGIN, requiredMigrations: [] });
  const headers = { host: "127.0.0.1:3200", origin: ORIGIN, cookie: "synthetic=session",
    "x-seats-csrf": app.seatsAuth.csrfToken({ userId: ACTOR, sessionId: COMMAND }) };
  return { ...f, app, headers };
}

test("strict new marker parser rejects client IDs and malformed shapes", () => {
  assert.deepEqual(parseMarkerPayload(fresh), fresh);
  for (const bad of [legacy, {}, null, [], { ...fresh, extra: 1 }, { label: "", intent: "foundation.marker" }]) {
    assert.equal(parseMarkerPayload(bad), null);
  }
});

const LETTER_TENANT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const DISTINCT_TENANT = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

test("same validated tenant UUID case variants replay the unchanged legacy intent", async () => {
  // what_bug_this_catches: raw UUID string inequality denying a recorded retry before lookup.
  for (const [authorizedTenant, envelopeTenant] of [
    [LETTER_TENANT, LETTER_TENANT.toUpperCase()],
    [LETTER_TENANT.toUpperCase(), LETTER_TENANT],
  ]) {
    const f = fixture(legacy, LETTER_TENANT);
    const command = { ...envelope(legacy), tenant_context: envelopeTenant! };
    assert.deepEqual(await applyFoundationCommand(f.tx, { ...actor, tenantId: authorizedTenant! }, command, clock),
      { family: "already_applied", commandId: COMMAND, committedVersion: 1 });
    assert.deepEqual(f.calls[0]!.params, [authorizedTenant, ACTOR, COMMAND]);
    assert.equal(f.writes().length, 0);
    assert.equal(command.payload, legacy, "original payload/digest input is retained");
    assert.equal(command.command_id, COMMAND);
  }
});

test("distinct letter UUIDs and invalid identities refuse before any receipt SQL", async () => {
  for (const [authorizedTenant, envelopeTenant] of [
    [LETTER_TENANT, DISTINCT_TENANT],
    [LETTER_TENANT.toUpperCase(), DISTINCT_TENANT.toUpperCase()],
    ["invalid-tenant", "invalid-tenant"],
    [LETTER_TENANT, "invalid-tenant"],
    ["invalid-tenant", LETTER_TENANT],
  ]) {
    const f = fixture(legacy, LETTER_TENANT);
    assert.deepEqual(await applyFoundationCommand(f.tx, { ...actor, tenantId: authorizedTenant! },
      { ...envelope(legacy), tenant_context: envelopeTenant! }, clock), { family: "forbidden" });
    assert.equal(f.calls.length, 0);
    assert.equal(f.writes().length, 0);
  }
});

test("case-equivalent UUIDs do not grant missing legacy receipts or change new creation", async () => {
  for (const [authorizedTenant, envelopeTenant] of [
    [LETTER_TENANT, LETTER_TENANT.toUpperCase()],
    [LETTER_TENANT.toUpperCase(), LETTER_TENANT],
  ]) {
    const who = { ...actor, tenantId: authorizedTenant! };
    const absent = fixture(undefined, LETTER_TENANT);
    assert.deepEqual(await applyFoundationCommand(absent.tx, who,
      { ...envelope(legacy), tenant_context: envelopeTenant! }, clock), { family: "forbidden" });
    assert.equal(absent.calls.length, 1, "only the scoped receipt lookup is permitted");
    assert.equal(absent.writes().length, 0);
    const f = fixture(undefined, LETTER_TENANT);
    const command = { ...envelope(fresh), tenant_context: envelopeTenant! };
    const created = await applyFoundationCommand(f.tx, who, command, clock);
    assert.equal(created.family, "committed");
    assert.equal(f.calls.filter((c) => /INSERT INTO tenant_marker/.test(c.sql)).length, 1);
    assert.equal(f.calls.filter((c) => /INSERT INTO domain_outbox/.test(c.sql)).length, 1);
    const before = f.writes().length;
    assert.equal((await applyFoundationCommand(f.tx, who, command, clock)).family, "already_applied");
    assert.equal(f.writes().length, before);
    assert.equal(command.payload, fresh);
  }
});

test("new marker uses server UUID and same command ID replays without duplicate effects", async () => {
  // what_bug_this_catches: conflating client command identity with generated marker identity.
  const f = fixture();
  const command = envelope(fresh);
  const first = await applyFoundationCommand(f.tx, actor, command, clock);
  assert.equal(first.family, "committed");
  const marker = f.calls.find((c) => /INSERT INTO tenant_marker/.test(c.sql))!;
  assert.match(marker.params[1] as string, /^[0-9a-f-]{36}$/);
  assert.notEqual(marker.params[1], COMMAND);
  const outbox = f.calls.find((c) => /INSERT INTO domain_outbox/.test(c.sql))!;
  assert.equal(outbox.params[2], COMMAND);
  assert.equal(JSON.parse(outbox.params[4] as string).marker_id, marker.params[1]);
  const before = f.writes().length;
  assert.deepEqual(await applyFoundationCommand(f.tx, actor, command, clock), { family: "already_applied", commandId: COMMAND, committedVersion: 1 });
  assert.equal(f.writes().length, before);
  assert.equal(command.command_id, COMMAND);
});

test("old authorized recorded marker retries replay before strict creation validation", async () => {
  // what_bug_this_catches: a lost pre-upgrade response permanently becoming a422/throw.
  const f = fixture(legacy);
  assert.deepEqual(await applyFoundationCommand(f.tx, actor, envelope(legacy), clock), { family: "already_applied", commandId: COMMAND, committedVersion: 1 });
  assert.equal(f.writes().length, 0);
  assert.deepEqual(f.calls[0]!.params, [TENANT, ACTOR, COMMAND]);
});

test("modified legacy intent conflicts without new marker or outbox", async () => {
  const f = fixture(legacy);
  assert.deepEqual(await applyFoundationCommand(f.tx, actor, envelope({ ...legacy, label: "Changed" }), clock), { family: "idempotency_conflict" });
  assert.equal(f.writes().length, 0);
});

test("legacy replay cannot create or cross actor and tenant receipt boundaries", async () => {
  for (const who of [actor, { ...actor, actorId: OTHER }, { ...actor, tenantId: OTHER }]) {
    const f = fixture(who === actor ? undefined : legacy);
    assert.deepEqual(await applyFoundationCommand(f.tx, who, envelope(legacy), clock), { family: "forbidden" });
    assert.equal(f.writes().length, 0);
    if (who.tenantId !== TENANT) assert.equal(f.calls.length, 0);
  }
});

test("production command route admits only authorized recorded legacy replay", async () => {
  const b = await route(legacy);
  try {
    const result = await b.app.inject({ method: "POST", url: "/v1/commands", headers: b.headers, payload: envelope(legacy) });
    assert.equal(result.statusCode, 200);
    assert.deepEqual(result.json(), { family: "already_applied", commandId: COMMAND, committedVersion: 1 });
    assert.equal(result.headers["cache-control"], "no-store");
    assert.equal(b.writes().length, 0);
    const conflict = await b.app.inject({ method: "POST", url: "/v1/commands", headers: b.headers, payload: envelope({ ...legacy, intent: "foundation.changed" }) });
    assert.deepEqual(conflict.json(), { family: "idempotency_conflict" });
    const unknown = await b.app.inject({ method: "POST", url: "/v1/commands", headers: b.headers, payload: { ...envelope(legacy), command_id: OTHER } });
    assert.deepEqual(unknown.json(), { family: "forbidden" });
    assert.equal(b.writes().length, 0);
  } finally { await b.app.close(); }
});

test("malformed payload is422 before SQL and current session/CSRF/ward gates still apply", async () => {
  const b = await route(legacy);
  try {
    for (const payload of [{ ...legacy, marker_id: "bad" }, { ...legacy, extra: true }, { marker_id: MARKER }, { ...fresh, intent: 1 }]) {
      const result = await b.app.inject({ method: "POST", url: "/v1/commands", headers: b.headers, payload: envelope(payload) });
      assert.equal(result.statusCode, 422);
      assert.deepEqual(result.json(), { error: "invalid_request" });
      assert.equal(result.headers["cache-control"], "no-store");
      assert.equal(b.calls.length, 0);
    }
    for (const [headers, code] of [[{ ...b.headers, cookie: "" }, 401], [{ ...b.headers, "x-seats-csrf": "wrong" }, 403]] as const) {
      assert.equal((await b.app.inject({ method: "POST", url: "/v1/commands", headers, payload: envelope(legacy) })).statusCode, code);
      assert.equal(b.calls.length, 0);
    }
    const denied = await b.app.inject({ method: "POST", url: "/v1/commands", headers: b.headers, payload: { ...envelope(legacy), tenant_context: OTHER } });
    assert.equal(denied.statusCode, 403);
    assert.deepEqual(denied.json(), { family: "forbidden" });
    assert.equal(b.calls.some((c) => /SELECT payload_digest/.test(c.sql)), false);
    assert.equal(b.writes().length, 0);
  } finally { await b.app.close(); }
});
