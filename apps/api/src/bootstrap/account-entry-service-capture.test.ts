// Scripted pool/provider/clock controls. No PG, SDK activation or real delivery.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Pool } from "pg";
import type { AuthOptions } from "./auth.ts";
import { composeAccountEntry, type AccountEntryProvider, type EntryLifetime } from "./account-entry-service.ts";

interface Counts { a: number; b: number; originalSend: number; replacementSend: number }
interface MutableInputs {
  options: AuthOptions; lifetime: EntryLifetime; provider: AccountEntryProvider; poolB: Pool; counts: Counts;
}
function capturedFixture(mutate: (input: MutableInputs) => void) {
  const inserted: unknown[][] = [];
  const counts: Counts = { a: 0, b: 0, originalSend: 0, replacementSend: 0 };
  let commits = 0;
  const lifetime: EntryLifetime = { now: () => new Date("2026-10-15T04:00:00Z"), expiresInMs: 300000, maxAttempts: 2, claimTtlMs: 10000 };
  const provider: AccountEntryProvider = {
    async sendOtp() { counts.originalSend++; return "sent"; },
    async verifyProof() { return { kind: "invalid" }; },
  };
  const makePool = (name: "a" | "b"): Pool => ({
    async connect() {
      counts[name]++;
      return {
        async query(sql: string, params: readonly unknown[] = []) {
          // The mutation occurs while the service awaits its first real kernel COMMIT.
          if (sql === "COMMIT" && commits++ === 0) mutate({ options, lifetime, provider, poolB, counts });
          if (sql.includes("seats_lock_entry")) return { rows: [{ locked: true }] };
          if (sql.includes("entry:persist")) { inserted.push([...params]); return { rows: [{ challenge_id: params[0] }] }; }
          if (sql.includes("entry:delivery-claim") || sql.includes("entry:settle")) return { rows: [{ challenge_id: params[0] }] };
          return { rows: [] };
        },
        release() {},
      };
    },
  } as unknown as Pool);
  const poolA = makePool("a"), poolB = makePool("b");
  const options: AuthOptions = {
    pool: poolA, secret: "synthetic-capture-test-secret-only", publicOrigin: "http://127.0.0.1", secureCookies: false,
    otp: { async sendOtp() { assert.fail("raw SDK send is outside this test"); } },
  };
  return { entry: composeAccountEntry(options, provider, lifetime), inserted, counts };
}

test("entry lifetime selection survives caller mutation during COMMIT", async () => {
  const f = capturedFixture(({ lifetime }) => {
    lifetime.expiresInMs = 900000; lifetime.maxAttempts = 99; lifetime.claimTtlMs = 500000;
    lifetime.now = () => new Date("2036-01-01T00:00:00Z");
  });
  await f.entry.begin({ flow: "signup", phone: "+12025550123" });
  assert.equal(f.inserted.length, 1);
  assert.deepEqual(f.inserted[0]?.slice(6), ["2026-10-15T04:05:00.000Z", 2, 10000]);
});

test("entry provider callback selection survives replacement during COMMIT", async () => {
  const f = capturedFixture(({ provider, counts }) => {
    provider.sendOtp = async () => { counts.replacementSend++; return "sent"; };
  });
  await f.entry.begin({ flow: "signup", phone: "+12025550123" });
  assert.equal(f.counts.originalSend, 1);
  assert.equal(f.counts.replacementSend, 0);
});

test("entry uses the selected pool for enqueue and subsequent requests", async () => {
  const f = capturedFixture(({ options, poolB }) => { options.pool = poolB; });
  await f.entry.begin({ flow: "signup", phone: "+12025550123" });
  await f.entry.begin({ flow: "signin", phone: "+12025550124" });
  assert.ok(f.counts.a >= 4);
  assert.equal(f.counts.b, 0);
});
