import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "pg";
import type { PgBoss } from "pg-boss";
import { relayOutbox } from "../src/outbox-relay.ts";
import { OUTBOX_QUEUES, isOutboxQueue } from "../src/queues.ts";

// what_bug_this_catches: publication was absent from the relay's queue allowlist,
// then would inherit pg-boss retries that the native worker correctly refuses.
// Scripted transport verifies routing/atomic handoff, not physical DB execution.
function fixture(intent: string) {
  const order: string[] = [];
  const selected: unknown[][] = [];
  const sends: { name: string; data: unknown; options: Record<string, unknown> }[] = [];
  const row = { tenant_id: "tenant", outbox_id: "outbox", command_id: "command", intent, payload: { untrusted: true } };
  const client = {
    async query(sql: string, values?: unknown[]) {
      order.push(sql);
      if (sql.includes("NOT (intent")) return { rows: [{ outbox_id: "unknown" }] };
      if (sql.includes("intent = ANY")) { selected.push(values ?? []); return { rows: [row] }; }
      return { rows: [] };
    },
    release() { order.push("RELEASE"); },
  };
  const pool = { async connect() { return client; } } as unknown as Pool;
  const boss = { async send(name: string, data: unknown, options: Record<string, unknown>) {
    order.push("SEND"); sends.push({ name, data, options }); return row.outbox_id;
  } } as unknown as PgBoss;
  return { pool, boss, order, selected, sends, row, client };
}

test("publication is routable and handed atomically with zero business retries", async () => {
  assert.equal(isOutboxQueue("messaging.dispatch"), true);
  assert.equal(isOutboxQueue("unbuilt.family"), false);
  const f = fixture("messaging.dispatch");
  assert.deepEqual(await relayOutbox(f.pool, f.boss), { handed: ["outbox"], unknownIntents: ["unknown"] });
  assert.deepEqual(f.selected[0]?.[1], [...OUTBOX_QUEUES]);
  const sent = f.sends[0]!;
  assert.equal(sent.name, "messaging.dispatch");
  assert.equal(sent.options.retryLimit, 0);
  assert.equal(sent.options.id, "outbox");
  assert.deepEqual(sent.data, { tenant_id: "tenant", outbox_id: "outbox", command_id: "command", payload: f.row.payload });
  const db = sent.options.db as { executeSql(sql: string, args: unknown[]): Promise<unknown> };
  await db.executeSql("QUEUE_INSERT_SAME_CLIENT", []);
  assert.ok(f.order.includes("QUEUE_INSERT_SAME_CLIENT"));
  assert.ok(f.order.indexOf("SEND") < f.order.findIndex(sql => sql.startsWith("UPDATE domain_outbox")));
  assert.equal(f.order.filter(sql => sql === "COMMIT").length, 1);
  assert.equal(f.order.filter(sql => sql === "ROLLBACK").length, 0);
  assert.equal(f.order.filter(sql => sql === "RELEASE").length, 1);
});

test("foundation queue keeps its existing retry policy", async () => {
  const f = fixture("foundation.marker");
  await relayOutbox(f.pool, f.boss);
  assert.equal(Object.hasOwn(f.sends[0]!.options, "retryLimit"), false);
});

test("failed handoff rolls back and never advances or retries the domain job", async () => {
  const f = fixture("messaging.dispatch"), failure = new Error("handoff interrupted");
  await assert.rejects(relayOutbox(f.pool, f.boss, { afterSend: async () => { throw failure; } }), error => error === failure);
  assert.equal(f.sends.length, 1);
  assert.equal(f.sends[0]!.options.retryLimit, 0);
  assert.equal(f.order.some(sql => sql.startsWith("UPDATE domain_outbox")), false);
  assert.equal(f.order.includes("COMMIT"), false);
  assert.equal(f.order.includes("ROLLBACK"), true);
  assert.equal(f.order.at(-1), "RELEASE");
});
