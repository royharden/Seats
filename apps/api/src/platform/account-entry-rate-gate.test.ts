/** Actual copied withTransaction + reviewed limiter, scripted Pool only; no PG/SDK/session proof. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHmac } from "node:crypto";
import type { Pool } from "pg";
import type { FastifyRequest } from "fastify";
import { createAccountEntryRateGate, type EntryRateGateOptions, type EntryGateInput } from "./account-entry-rate-gate.ts";
const id = "b5000000-0000-4000-8000-000000000001", userId = "b5000000-0000-4000-8000-000000000002";
const sessionId = "b5000000-0000-4000-8000-000000000003", phone = "+12025550123";
const session = { userId, sessionId }, secret = new Uint8Array(32).fill(3);
const budgets = () => Object.fromEntries(["phone-start", "phone-verify", "email-start", "email-verify"].map(route => [route,
  { contact: { maximum: 2, windowMs: 3000 }, origin: { maximum: 4, windowMs: 5000 }, principal: { maximum: 6, windowMs: 7000 } }])) as EntryRateGateOptions["budgets"];
function request(address = "192.0.2.10") {
  return { raw: { socket: { remoteAddress: address } }, headers: { "x-forwarded-for": "203.0.113.99" }, body: { phone: "+19999999999", userId: "spoof", code: "123456" } } as unknown as FastifyRequest;
}
function fixture(patch: { allowed?: boolean; unknown?: boolean; phones?: string[]; expiredAfter?: boolean; mutex?: boolean; commitLoss?: number; actualSession?: typeof session | null; sessionError?: boolean } = {}) {
  const events: string[] = [], queries: { sql: string; params: unknown[]; transaction: number }[] = [];
  let acquired = 0, read = 0, currentReads = 0, currentPhone = phone;
  const pool = { connect: async () => {
    const transaction = ++acquired; events.push(`acquire${transaction}`);
    return { query: async (sql: string, params?: unknown[]) => {
      queries.push({ sql, params: params ?? [], transaction }); events.push(`${transaction}:${sql.startsWith("/*") ? sql.split(" */")[0] + " */" : sql}`);
      if (sql === "COMMIT" && transaction === patch.commitLoss) throw Error("COMMIT response lost");
      if (sql.includes("seats_lock_entry_challenges")) return { rows: [{ locked: patch.mutex !== false }] };
      if (sql.includes("rate-gate:binding")) { currentPhone = patch.phones?.[read++] ?? phone; return { rows: patch.unknown ? [] : [{ challenge_id: id, normalized_phone: currentPhone, flow: "signin" }] }; }
      if (sql.includes("rate-gate:current")) return { rows: (patch.expiredAfter && ++currentReads === 3) || params?.[0] !== id || params?.[1] !== currentPhone || params?.[2] !== "signin" ? [] : [{ challenge_id: id }] };
      if (sql.includes("seats_spend_entry_rate")) return { rows: [{ allowed: patch.allowed !== false }] };
      return { rows: [] };
    }, release: (destroy?: boolean) => { events.push(`${transaction}:release:${destroy === true ? "destroy" : "ordinary"}`); } };
  } } as unknown as Pool;
  const options: EntryRateGateOptions = { pool, secret, budgets: budgets(), auth: { session: async () => {
    events.push("canonical-session"); if (patch.sessionError) throw Error("resolver unavailable"); return patch.actualSession ?? null;
  } } };
  const gate = createAccountEntryRateGate(options);
  const start = (r = request(), currentSession: typeof session | null = null): Extract<EntryGateInput, { kind: "begin" }> => ({ kind: "begin", flow: "signin", phone, request: r, currentSession });
  const verify = (): EntryGateInput => ({ kind: "verify", challengeId: id, request: request(), currentSession: null });
  return { gate, options, events, queries, start, verify, spent: () => queries.filter(q => q.sql.includes("seats_spend_entry_rate")) };
}
test("begin uses actual limiter + dedicated kernel and commits before caller auth/provider work", async () => {
  const f = fixture(); assert.equal(await f.gate.consume(f.start()), "allow");
  f.events.push("later-auth-failure");
  assert.ok(f.events.indexOf("1:COMMIT") < f.events.indexOf("later-auth-failure")); assert.equal(f.events.at(-2), "1:release:ordinary");
  assert.equal(f.queries.some(q => q.sql === "ROLLBACK"), false); assert.equal(f.spent().length, 1);
});
test("known/unknown begin contact has identical prelookup transaction path and no identity query", async () => {
  const f = fixture(); await f.gate.consume(f.start()); await f.gate.consume({ ...f.start(), phone: "+12025550124" });
  assert.deepEqual(f.queries.filter(q => q.transaction === 1).map(q => q.sql), f.queries.filter(q => q.transaction === 2).map(q => q.sql));
  assert.equal(f.queries.some(q => /identity_user|account_entry_challenge/.test(q.sql)), false);
});
test("limited quota also commits; later failure cannot refund reservation", async () => {
  const f = fixture({ allowed: false }); assert.equal(await f.gate.consume(f.start()), "deny");
  assert.ok(f.events.includes("1:COMMIT")); assert.equal(f.queries.some(q => q.sql === "ROLLBACK"), false);
});
test("verify uses durable phone, mutex before rows, post-lock clock, revalidation and separate rate commit", async () => {
  const f = fixture(); assert.equal(await f.gate.consume(f.verify()), "allow");
  assert.equal(f.spent().length, 1); assert.equal(f.spent()[0]!.transaction, 2);
  for (const n of [1, 2]) {
    const sql = f.queries.filter(q => q.transaction === n).map(q => q.sql);
    assert.ok(sql.findIndex(q => q.includes("seats_lock_entry_challenges")) < sql.findIndex(q => q.includes("FOR UPDATE")));
    assert.ok(sql.findIndex(q => q.includes("FOR UPDATE")) < sql.findIndex(q => q.includes("expires_at>clock_timestamp()")));
  }
  const key = (f.spent()[0]!.params[0] as string[])[0];
  assert.equal(key, createHmac("sha256", secret).update(JSON.stringify(["seats-entry-rate-v1", "phone-verify", "contact", phone])).digest("hex"));
  assert.ok(f.events.includes("1:COMMIT") && f.events.includes("2:COMMIT"));
});
test("challenge binding race between read and rate transaction denies without spending", async () => {
  const f = fixture({ phones: [phone, "+12025550124"] }); assert.equal(await f.gate.consume(f.verify()), "deny");
  assert.equal(f.spent().length, 0); assert.ok(f.events.includes("2:ROLLBACK"));
});
test("expiry after rate wait denies yet commits the already spent reservation", async () => {
  const f = fixture({ expiredAfter: true }); assert.equal(await f.gate.consume(f.verify()), "deny");
  assert.equal(f.spent().length, 1); assert.ok(f.events.includes("2:COMMIT")); assert.equal(f.events.includes("2:ROLLBACK"), false);
});
test("unknown challenge denies but commits origin quota without fabricated contact", async () => {
  const f = fixture({ unknown: true }); assert.equal(await f.gate.consume(f.verify()), "deny");
  assert.equal(f.spent().length, 1); assert.deepEqual(f.spent()[0]!.params[0],[createHmac("sha256", secret).update(JSON.stringify(["seats-entry-rate-v1", "phone-verify", "origin", "192.0.2.10"])).digest("hex")]); assert.ok(f.events.includes("1:COMMIT") && f.events.includes("2:COMMIT"));
});
test("missing canonical entry mutex denies and rolls back before binding/rate reads", async () => {
  const f = fixture({ mutex: false }); assert.equal(await f.gate.consume(f.verify()), "deny");
  assert.equal(f.spent().length, 0); assert.equal(f.queries.some(q => q.sql.includes("rate-gate:binding")), false); assert.ok(f.events.includes("1:ROLLBACK"));
});
test("supplied/DTO principal cannot replace actual cookie session or downgrade to anonymous", async () => {
  const a = fixture(); assert.equal(await a.gate.consume(a.start(request(), session)), "deny"); assert.equal(a.queries.length, 0);
  const b = fixture({ actualSession: session }); assert.equal(await b.gate.consume(b.start()), "deny"); assert.equal(b.queries.length, 0);
  const c = fixture({ actualSession: session }); assert.equal(await c.gate.consume(c.start(request(), session)), "allow");
  assert.equal((c.spent()[0]!.params[0] as string[]).length, 3);
});
test("resolver failure is deny, never anonymous fallback or actual unsafe SDK acceptance", async () => {
  const f = fixture({ sessionError: true }); assert.equal(await f.gate.consume(f.start()), "deny"); assert.equal(f.queries.length, 0);
});
test("only actual socket address is used, never body/forwarded header/request.ip fallback", async () => {
  const f = fixture(); assert.equal(await f.gate.consume(f.start(request("invalid"))), "deny"); assert.equal(f.queries.length, 0);
  assert.equal(await f.gate.consume(f.start()), "allow");
  const key = (f.spent()[0]!.params[0] as string[])[1];
  assert.equal(key, createHmac("sha256", secret).update(JSON.stringify(["seats-entry-rate-v1", "phone-start", "origin", "192.0.2.10"])).digest("hex"));
});
test("input/socket/session/config mutations across resolver await cannot retarget captured intent", async () => {
  const f = fixture(); let finish!: (value: null) => void;
  f.options.auth.session = () => new Promise(resolve => { finish = resolve; });
  const localSecret = new Uint8Array(secret), options = { ...f.options, secret: localSecret }, gate = createAccountEntryRateGate(options);
  const input = f.start(), pending = gate.consume(input); (input as { phone: string }).phone = "+12025550124";
  (input.request.raw.socket as { remoteAddress: string }).remoteAddress = "203.0.113.8"; localSecret.fill(9);
  finish(null); assert.equal(await pending, "allow");
  assert.equal((f.spent()[0]!.params[0] as string[])[0], createHmac("sha256", secret).update(JSON.stringify(["seats-entry-rate-v1", "phone-start", "contact", phone])).digest("hex"));
});
test("uncertain rate COMMIT denies, destroys unsafe client, never retries", async () => {
  const f = fixture({ commitLoss: 1 }); assert.equal(await f.gate.consume(f.start()), "deny");
  assert.equal(f.spent().length, 1); assert.ok(f.events.includes("1:release:destroy")); assert.equal(f.events.filter(e => e.startsWith("acquire")).length, 1);
});
test("constructor/ingress fail closed for missing DB/resolver/secret/budget or noncanonical E164", async () => {
  const f = fixture();
  for (const patch of [{ auth: {} }, { pool: {} }, { secret: new Uint8Array(0) }, { budgets: {} }]) assert.throws(() => createAccountEntryRateGate({ ...f.options, ...patch } as EntryRateGateOptions));
  assert.equal(await f.gate.consume({ ...f.start(), phone: "(202) 555-0123" }), "deny"); assert.equal(f.queries.length, 0);
});
