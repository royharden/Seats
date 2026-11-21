/** Injected SQL rows/transport only. Tests assert adapter boundaries; no live PG/provider proof. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Pool } from "pg";
import type { EntryBinding } from "../../../../packages/domain/auth/src/entry-challenge-store.ts";
import { createTwilioVerifyEntryProvider, type TwilioVerifyEntryOptions } from "./twilio-verify-entry-provider.ts";
const ID = "a7100000-0000-4000-8000-000000000001", CLAIM = "a7100000-0000-4000-8000-000000000002", NEXT = "a7100000-0000-4000-8000-000000000003", USER = "a7100000-0000-4000-8000-000000000004";
const phone = "+12025550123", account = "AC" + "a".repeat(32), service = "VA" + "b".repeat(32), sid = "VE" + "c".repeat(32);
const start = Date.parse("2026-10-18T04:00:00Z"), expiry = new Date(start + 60_000).toISOString();
const binding = (patch: Partial<EntryBinding> = {}): EntryBinding => ({ challengeId: ID, flow: "signup", phone,
  existingUserId: null, requestOtp: true, allowAccountCreation: true, expiresAt: expiry, ...patch });
type Journal = { digest: unknown; account: unknown; service: unknown; expiry: unknown; deliveryClaim: unknown;
  delivery: unknown; check: unknown; sid: unknown; lastClaim: unknown };
function fixture() {
  const events: string[] = [], calls: { url: string; init: Readonly<RequestInit> }[] = [];
  const flags = { role: "seats_app", isolation: "read committed", mutex: true, expired: false, identity: null as string | null,
    tableMissing: false, duplicateSid: false, commitFault: false, releaseFault: false, stage: "delivery-claimed", claim: CLAIM,
    replyStatus: "approved", transportFault: false, duringRemote: (() => {}) as () => void };
  let journal: Journal | null = null;
  const row = { challenge_id: ID, flow: "signup", normalized_phone: phone, existing_user_id: null,
    request_otp: true, allow_account_creation: true, expires_at: expiry, claim_id: CLAIM };
  const pool = { async connect() {
    let saved: Journal | null = null;
    return {
      async query(sql: string, params: readonly unknown[] = []) {
        const label = sql.match(/\/\* verify-provider:([^ ]+) \*\//)?.[1] ?? sql;
        events.push(label);
        if (sql === "BEGIN") { saved = structuredClone(journal); return { rows: [] }; }
        if (sql === "ROLLBACK") { if (!flags.commitFault) journal = saved; return { rows: [] }; }
        if (sql === "COMMIT") { if (flags.commitFault) throw Error("commit uncertainty"); return { rows: [] }; }
        if (label === "role") return { rows: [{ actor: flags.role, login: flags.role, isolation: flags.isolation }] };
        if (sql.includes("seats_lock_entry_challenges")) return { rows: [{ locked: flags.mutex }] };
        if (label === "current") return { rows: flags.expired || params[0] !== ID || params[1] !== flags.stage || params[2] !== null && params[2] !== flags.claim
          ? [] : [{ ...row, claim_id: flags.claim }] };
        if (label === "identity") return { rows: flags.identity ? [{ id: flags.identity }] : [] };
        if (flags.tableMissing) throw Error("relation absent");
        if (label === "reserve-send") {
          if (journal) return { rows: [] };
          journal = { digest: params[1], account: params[2], service: params[3], expiry: params[4], deliveryClaim: params[5], delivery: "pending", check: "idle", sid: null, lastClaim: null };
          return { rows: [{ challenge_id: ID }] };
        }
        if (!journal || journal.digest !== params[1] || journal.account !== params[2] || journal.service !== params[3] || journal.expiry !== params[4]) return { rows: [] };
        if (label === "finish-send") {
          if (flags.duplicateSid) throw Object.assign(Error("unique SID"), { code: "23505" });
          if (journal.delivery !== "pending" || journal.deliveryClaim !== params[5] || journal.sid !== null) return { rows: [] };
          journal.delivery = params[6]; journal.sid = params[7]; return { rows: [{ challenge_id: ID }] };
        }
        if (label === "reserve-check") {
          if (journal.delivery !== "sent" || journal.check !== "idle" || !journal.sid || journal.lastClaim === params[5]) return { rows: [] };
          journal.check = "pending"; journal.lastClaim = params[5]; return { rows: [{ verification_sid: journal.sid }] };
        }
        if (label === "finish-check") {
          if (journal.check !== "pending" || journal.lastClaim !== params[5] || journal.sid !== params[6]) return { rows: [] };
          journal.check = params[7]; return { rows: [{ challenge_id: ID }] };
        }
        throw Error("unexpected SQL");
      },
      release(discard?: unknown) { events.push(discard ? "release-discard" : "release"); if (flags.releaseFault) throw Error("release uncertainty"); },
    };
  } } as unknown as Pool;
  const options: TwilioVerifyEntryOptions = { pool, accountSid: account, serviceSid: service,
    credential: { kind: "api-key", apiKeySid: "SK" + "d".repeat(32), secret: "e".repeat(32) }, codeLength: 6, requestTimeoutMs: 100,
    transport: async (url, init) => {
      assert.equal(events.at(-1), "release", "external call only after reserve COMMIT/release");
      events.push("remote"); calls.push({ url, init }); flags.duringRemote();
      if (flags.transportFault) throw Error("provider unavailable private details");
      return { status: 201, url, redirected: false, body: new Response(JSON.stringify({ account_sid: account, service_sid: service,
        sid, to: phone, channel: "sms", status: url.endsWith("/Verifications") ? "pending" : flags.replyStatus })).body };
    } };
  const provider = createTwilioVerifyEntryProvider(options);
  const verify = () => { flags.stage = "verification-claimed"; flags.claim = NEXT; };
  return { provider, options, events, calls, flags, row, verify, journal: () => journal };
}
test("durable reserve precedes send, provider SID is recorded before sent, and exact proof is minimal", async () => {
  const f = fixture(); assert.equal(await f.provider.sendOtp(binding()), "sent"); assert.equal(f.journal()?.sid, sid);
  assert.ok(f.events.indexOf("COMMIT") < f.events.indexOf("remote")); assert.ok(f.events.indexOf("remote") < f.events.indexOf("finish-send"));
  f.verify(); const proof = await f.provider.verifyProof(binding(), "123456");
  assert.deepEqual(proof, { kind: "verified", challengeId: ID, flow: "signup", phone, existingUserId: null });
  assert.equal(f.journal()?.check, "approved"); assert.equal(f.calls.length, 2);
  assert.deepEqual(Object.keys(f.provider).sort(), ["sendOtp", "verifyProof"]);
});
test("restart reuses durable SID but cannot repeat a send or approved proof", async () => {
  const f = fixture(); await f.provider.sendOtp(binding()); const restarted = createTwilioVerifyEntryProvider(f.options);
  assert.equal(await restarted.sendOtp(binding()), "uncertain"); assert.equal(f.calls.length, 1);
  f.verify(); assert.equal((await restarted.verifyProof(binding(), "123456")).kind, "verified");
  assert.notEqual((await f.provider.verifyProof(binding(), "123456")).kind, "verified"); assert.equal(f.calls.length, 2);
});
test("ambiguous send is durable, never retried after restart and cannot verify", async () => {
  const f = fixture(); f.flags.transportFault = true;
  assert.equal(await f.provider.sendOtp(binding()), "uncertain"); assert.equal(f.journal()?.delivery, "uncertain");
  f.flags.transportFault = false; const restarted = createTwilioVerifyEntryProvider(f.options);
  assert.equal(await restarted.sendOtp(binding()), "uncertain"); f.verify();
  assert.notEqual((await restarted.verifyProof(binding(), "123456")).kind, "verified"); assert.equal(f.calls.length, 1);
});
test("unknown/expired or suppressed challenge cannot send or prove", async () => {
  for (const missing of ["expired", "unknown", "suppressed"]) {
    const f = fixture(); if (missing === "expired") f.flags.expired = true;
    const b = missing === "unknown" ? binding({ challengeId: NEXT }) : missing === "suppressed" ? binding({ flow: "signin", requestOtp: false, allowAccountCreation: false }) : binding();
    assert.notEqual(await f.provider.sendOtp(b), "sent"); assert.notEqual((await f.provider.verifyProof(b, "123456")).kind, "verified"); assert.equal(f.calls.length, 0);
  }
});
test("immutable challenge/phone/user/flow/flags/expiry mismatch refuses before transport", async () => {
  const f = fixture(); await f.provider.sendOtp(binding()); f.verify();
  for (const b of [binding({ challengeId: NEXT }), binding({ phone: "+12025550124" }), binding({ existingUserId: USER, allowAccountCreation: false }),
    binding({ flow: "signin", existingUserId: USER, allowAccountCreation: false }), binding({ requestOtp: false }), binding({ allowAccountCreation: false }),
    binding({ expiresAt: new Date(start + 61_000).toISOString() })]) assert.notEqual((await f.provider.verifyProof(b, "123456")).kind, "verified");
  assert.equal(f.calls.length, 1); assert.equal((await f.provider.verifyProof(binding(), "123456")).kind, "verified");
});
test("PostgreSQL timezone spelling binds the same immutable expiry instant", async () => {
  const f = fixture(); await f.provider.sendOtp(binding()); f.verify();
  assert.equal((await f.provider.verifyProof(binding({ expiresAt: "2026-10-18 04:01:00+00" }), "123456")).kind, "verified");
});
test("wrong role/isolation/mutex or absent journal refuses before provider", async () => {
  for (const flag of ["role", "isolation", "mutex", "tableMissing"] as const) {
    const f = fixture(); if (flag === "role") f.flags.role = "seats_worker"; if (flag === "isolation") f.flags.isolation = "repeatable read";
    if (flag === "mutex") f.flags.mutex = false; if (flag === "tableMissing") f.flags.tableMissing = true;
    assert.equal(await f.provider.sendOtp(binding()), "uncertain"); assert.equal(f.calls.length, 0);
    if (flag !== "tableMissing") assert.ok(!f.events.includes("reserve-send"));
  }
});
test("reserve COMMIT/release uncertainty never issues provider effects", async () => {
  for (const kind of ["commitFault", "releaseFault"] as const) {
    const f = fixture(); f.flags[kind] = true; assert.equal(await f.provider.sendOtp(binding()), "uncertain"); assert.equal(f.calls.length, 0);
    f.flags[kind] = false; assert.equal(await f.provider.sendOtp(binding()), "uncertain"); assert.equal(f.calls.length, 0);
  }
});
test("duplicate provider SID refuses usable delivery without reset or another send", async () => {
  const f = fixture(); f.flags.duplicateSid = true; assert.equal(await f.provider.sendOtp(binding()), "uncertain");
  assert.equal(f.journal()?.delivery, "pending"); assert.equal(await f.provider.sendOtp(binding()), "uncertain"); assert.equal(f.calls.length, 1);
});
test("expiry, current identity or claim change during send cannot report sent", async () => {
  for (const change of ["expired", "identity", "claim"] as const) {
    const f = fixture(); f.flags.duringRemote = () => { if (change === "expired") f.flags.expired = true;
      if (change === "identity") f.flags.identity = USER; if (change === "claim") f.flags.claim = NEXT; };
    assert.equal(await f.provider.sendOtp(binding()), "uncertain"); assert.equal(f.journal()?.delivery, "pending");
  }
});
test("remote approval after current binding revocation never returns proof", async () => {
  for (const change of ["expired", "identity", "claim"] as const) {
    const f = fixture(); await f.provider.sendOtp(binding()); f.verify(); f.flags.duringRemote = () => {
      if (change === "expired") f.flags.expired = true; if (change === "identity") f.flags.identity = USER; if (change === "claim") f.flags.claim = CLAIM;
    };
    assert.deepEqual(await f.provider.verifyProof(binding(), "123456"), { kind: "uncertain" }); assert.equal(f.journal()?.check, "pending");
  }
});
test("approved response COMMIT uncertainty preserves approved tombstone and cannot replay proof", async () => {
  const f = fixture(); await f.provider.sendOtp(binding()); f.verify(); f.flags.duringRemote = () => { f.flags.commitFault = true; };
  assert.deepEqual(await f.provider.verifyProof(binding(), "123456"), { kind: "uncertain" }); assert.equal(f.journal()?.check, "approved");
  f.flags.commitFault = false; f.flags.duringRemote = () => {}; assert.notEqual((await f.provider.verifyProof(binding(), "123456")).kind, "verified");
  assert.equal(f.calls.length, 2);
});
test("invalid remote code cannot reuse same canonical attempt; a new claim may check once", async () => {
  const f = fixture(); await f.provider.sendOtp(binding()); f.verify(); f.flags.replyStatus = "pending";
  assert.deepEqual(await f.provider.verifyProof(binding(), "123456"), { kind: "invalid" });
  assert.deepEqual(await f.provider.verifyProof(binding(), "123456"), { kind: "uncertain" }); assert.equal(f.calls.length, 2);
  f.flags.claim = CLAIM; f.flags.replyStatus = "approved";
  assert.equal((await f.provider.verifyProof(binding(), "123456")).kind, "verified"); assert.equal(f.calls.length, 3);
});
test("config and caller binding mutation cannot retarget an in-flight phone proof", async () => {
  const f = fixture(), b = binding(); f.flags.duringRemote = () => { b.phone = "+12025550124"; Object.assign(f.options, { codeLength: 4, serviceSid: "bad" }); };
  assert.equal(await f.provider.sendOtp(b), "sent"); f.flags.duringRemote = () => {}; f.verify();
  assert.equal((await f.provider.verifyProof(binding(), "123456")).kind, "verified");
});
test("unknown journal and wrong code shape never bootstrap a check or account effect", async () => {
  const f = fixture(); f.verify(); assert.notEqual((await f.provider.verifyProof(binding(), "123456")).kind, "verified");
  assert.deepEqual(await f.provider.verifyProof(binding(), "1234"), { kind: "invalid" }); assert.equal(f.calls.length, 0);
  assert.ok(!f.events.some(value => /activate|session|INSERT INTO public.identity_user/.test(value)));
});
