/** Scripted transaction/SQL-recorder controls, NOT PostgreSQL execution/contention proof. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { createHmac } from "node:crypto";
import { createAccountEntryRateLimiter, ENTRY_RATE_ROUTES, type EntryRateOptions, type EntryRateRoute, type EntryRateTx, type TrustedEntryCaller } from "./account-entry-rate-limit.ts";
const secret = new Uint8Array(32).fill(7);
const identity = { userId: "b5000000-0000-4000-8000-000000000001", sessionId: "b5000000-0000-4000-8000-000000000002" };
type Request = { body?: unknown };
function fixture(patch: Partial<EntryRateOptions<Request>> = {}) {
  const queries: { sql: string; params: readonly unknown[] }[] = [], events: string[] = [];
  const options: EntryRateOptions<Request> = {
    secret,
    // Synthetic test policy only; production has no defaults.
    budgets: Object.fromEntries(ENTRY_RATE_ROUTES.map(route => [route, { contact: { maximum: 2, windowMs: 3000 }, origin: { maximum: 3, windowMs: 4000 }, principal: { maximum: 4, windowMs: 5000 } }])) as EntryRateOptions<Request>["budgets"],
    normalizeContact: (channel, value) => typeof value === "string" ? `${channel}:${value.trim().toLowerCase()}` : null,
    trustedCaller: async () => ({ address: "192.0.2.10", session: null }),
    runRateTransaction: async work => {
      events.push("begin");
      const tx: EntryRateTx = { async query<T extends Record<string, unknown>>(sql: string, params: readonly unknown[]) {
        queries.push({ sql, params }); return [{ allowed: true }] as unknown as T[];
      } };
      const result = await work(tx); events.push("commit"); return result;
    }, ...patch,
  };
  return { options, queries, events, reserve: createAccountEntryRateLimiter(options) };
}
test("anonymous known/unknown-shaped contact attempts use same single DB reservation before lookup", async () => {
  const f = fixture();
  for (const contact of ["+12025550123", "+12025550124"]) assert.deepEqual(await f.reserve("phone-start", contact, {}), { status: "allowed" });
  assert.equal(f.queries.length, 2); assert.equal(f.queries[0]!.sql, f.queries[1]!.sql);
  assert.deepEqual(f.events, ["begin", "commit", "begin", "commit"]);
  for (const q of f.queries) { assert.equal((q.params[0] as string[]).length, 2); assert.match(q.sql, /^SELECT public\.seats_spend_entry_rate/); }
});
test("only HMAC keys/maxima/windows cross SQL boundary, never raw contacts/IP/session/secret", async () => {
  const f = fixture({ trustedCaller: async () => ({ address: "192.0.2.10", session: identity }) });
  await f.reserve("phone-start", "+12025550123", { body: { code: "654321", token: "secret-token" } });
  const q = f.queries[0]!, keys = q.params[0] as string[];
  assert.equal(keys.length, 3); for (const key of keys) assert.match(key, /^[a-f0-9]{64}$/);
  assert.deepEqual(q.params[1], [2, 3, 4]); assert.deepEqual(q.params[2], [3000, 4000, 5000]);
  const bytes = JSON.stringify(q); for (const value of ["+12025550123", "192.0.2.10", identity.userId, identity.sessionId, "654321", "secret-token"]) assert.ok(!bytes.includes(value));
  assert.equal(keys[0], createHmac("sha256", secret).update(JSON.stringify(["seats-entry-rate-v1", "phone-start", "contact", "phone:+12025550123"])).digest("hex"));
});
test("all four routes have disjoint contact and origin keys; no GET/session limiter", async () => {
  const f = fixture(); for (const route of ENTRY_RATE_ROUTES) await f.reserve(route, "same", {});
  assert.equal(new Set(f.queries.flatMap(q => q.params[0] as string[])).size, 8);
  assert.deepEqual(await f.reserve("session-get" as EntryRateRoute, "same", {}), { status: "unavailable" }); assert.equal(f.queries.length, 4);
});
test("normalization and secret/config are captured before caller await", async () => {
  const ownedSecret = new Uint8Array(secret), contact = { value: "original" };
  let finish!: (value: TrustedEntryCaller) => void;
  const f = fixture({ secret: ownedSecret, normalizeContact: (_channel, value) => (value as typeof contact).value,
    trustedCaller: () => new Promise(resolve => { finish = resolve; }) });
  const pending = f.reserve("phone-start", contact, {}); contact.value = "mutated"; ownedSecret.fill(9);
  (f.options.budgets["phone-start"].contact as { maximum: number }).maximum = 999;
  finish({ address: "192.0.2.10", session: null }); await pending;
  assert.equal((f.queries[0]!.params[0] as string[])[0], createHmac("sha256", secret).update(JSON.stringify(["seats-entry-rate-v1", "phone-start", "contact", "original"])).digest("hex"));
  assert.deepEqual(f.queries[0]!.params[1], [2, 3]);
});
test("body principal/address spoof cannot add or retarget server principal bucket", async () => {
  const f = fixture(); await f.reserve("phone-start", "contact", { body: { userId: identity.userId, address: "203.0.113.8" } });
  assert.equal((f.queries[0]!.params[0] as string[]).length, 2);
  const signed = fixture({ trustedCaller: async () => ({ address: "192.0.2.10", session: identity }) });
  await signed.reserve("phone-start", "contact", {}); assert.equal((signed.queries[0]!.params[0] as string[]).length, 3);
});
test("missing/untrusted caller and malformed session fail closed before DB", async () => {
  for (const value of [null, { address: "forged.example", session: null }, { address: "192.0.2.10", session: { userId: "body-user", sessionId: identity.sessionId } }]) {
    const f = fixture({ trustedCaller: async () => value }); assert.deepEqual(await f.reserve("phone-start", "contact", {}), { status: "unavailable" }); assert.equal(f.queries.length, 0);
  }
});
test("equivalent IPv6 origin strings use same opaque origin key", async () => {
  const a = fixture({ trustedCaller: async () => ({ address: "2001:db8::1", session: null }) });
  const b = fixture({ trustedCaller: async () => ({ address: "2001:0db8:0:0:0:0:0:1", session: null }) });
  await a.reserve("phone-start", "contact", {}); await b.reserve("phone-start", "contact", {});
  assert.equal((a.queries[0]!.params[0] as string[])[1], (b.queries[0]!.params[0] as string[])[1]);
});
test("DB over-limit result remains limited after dedicated transaction commits", async () => {
  let committed = false;
  const f = fixture({ runRateTransaction: async work => {
    const result = await work({ query: async <T extends Record<string, unknown>>() => [{ allowed: false }] as unknown as T[] });
    committed = true; return result;
  } });
  assert.deepEqual(await f.reserve("phone-verify", "contact", {}), { status: "limited" }); assert.equal(committed, true);
});
test("missing DB/schema, malformed row and uncertain COMMIT fail closed without retry", async () => {
  for (const rows of [[], [{ allowed: "yes" }], [{ allowed: true }, { allowed: true }]]) {
    const f = fixture({ runRateTransaction: async work => work({ query: async <T extends Record<string, unknown>>() => rows as unknown as T[] }) });
    assert.deepEqual(await f.reserve("phone-start", "contact", {}), { status: "unavailable" });
  }
  let calls = 0;
  const f = fixture({ runRateTransaction: async work => { calls++; await work({ query: async <T extends Record<string, unknown>>() => [{ allowed: true }] as unknown as T[] }); throw Error("COMMIT response lost + private secret"); } });
  assert.deepEqual(await f.reserve("phone-start", "contact", {}), { status: "unavailable" }); assert.equal(calls, 1);
  const absent = fixture({ runRateTransaction: async () => { throw Error("schema missing"); } }); assert.deepEqual(await absent.reserve("phone-start", "contact", {}), { status: "unavailable" });
});
test("invalid contact/normalizer failure sends no query and has no sensitive error", async () => {
  for (const normalizeContact of [() => null, () => " ", () => { throw Error("raw phone 123"); }]) {
    const f = fixture({ normalizeContact }); assert.deepEqual(await f.reserve("phone-start", "contact", {}), { status: "unavailable" }); assert.equal(f.queries.length, 0);
  }
});
test("constructor requires explicit complete bounded budgets, ports and secret", () => {
  const valid = fixture().options;
  for (const patch of [{ secret: new Uint8Array(31) }, { runRateTransaction: null }, { trustedCaller: null }, { normalizeContact: null }, { budgets: {} }]) {
    assert.throws(() => createAccountEntryRateLimiter({ ...valid, ...patch } as unknown as EntryRateOptions<Request>));
  }
  for (const value of [0, -1, 1.5, Infinity, NaN, 2_147_483_648]) {
    assert.throws(() => createAccountEntryRateLimiter({ ...valid, budgets: { ...valid.budgets, "phone-start": { ...valid.budgets["phone-start"], contact: { maximum: value, windowMs: 1000 } } } }));
    assert.throws(() => createAccountEntryRateLimiter({ ...valid, budgets: { ...valid.budgets, "phone-start": { ...valid.budgets["phone-start"], contact: { maximum: 1, windowMs: value } } } }));
  }
});
test("numbered SQL locks all buckets before DB-clock expiry and saturates before integer overflow", () => {
  const sql = readFileSync(new URL("../../../../packages/db/migrations/0011_account_entry_rate.sql", import.meta.url), "utf8");
  assert.match(sql, /ORDER BY key LOOP/); assert.match(sql, /ON CONFLICT\(bucket_key\) DO NOTHING/);
  assert.match(sql, /FOR UPDATE;/); assert.match(sql, /observed_at := clock_timestamp\(\)/);
  assert.ok(sql.indexOf("FOR UPDATE;") < sql.indexOf("observed_at := clock_timestamp()"));
  assert.match(sql, /window_ms \* interval '1 millisecond' <= observed_at/);
  assert.match(sql, /current_row\.spent >= p_maxima\[i\]/); assert.match(sql, /WHEN spent < p_maxima\[i\] THEN spent\+1 ELSE spent END/);
  assert.match(sql, /current_row\.window_ms <> p_windows_ms\[i\]/);
  assert.match(sql, /FORCE ROW LEVEL SECURITY/); assert.match(sql, /SECURITY DEFINER SET search_path = pg_catalog/);
  assert.doesNotMatch(sql, /SET ROLE|DISABLE ROW LEVEL SECURITY|BYPASSRLS\s*;/);
});

 test("origin-only unknown verification shares exact origin bucket without contact fabrication",async()=>{
   const f=fixture(); await f.reserve("phone-verify","contact",{});await f.reserve.originOnly("phone-verify",{});
   assert.equal(f.queries.length,2);assert.deepEqual(f.queries[1]!.params[0],[(f.queries[0]!.params[0] as string[])[1]]);
   assert.deepEqual(f.queries[1]!.params[1],[3]);assert.deepEqual(f.queries[1]!.params[2],[4000]);
 });
 test("origin-only failures cannot turn unknown challenge into allow or refund quota",async()=>{
   const absent=fixture({trustedCaller:async()=>null});assert.deepEqual(await absent.reserve.originOnly("phone-verify",{}),{status:"unavailable"});assert.equal(absent.queries.length,0);
   let attempts=0;const uncertain=fixture({runRateTransaction:async work=>{attempts++;await work({query:async<T extends Record<string,unknown>>()=>[{allowed:true}] as unknown as T[]});throw Error("commit lost");}});
   assert.deepEqual(await uncertain.reserve.originOnly("phone-verify",{}),{status:"unavailable"});assert.equal(attempts,1);
 });
