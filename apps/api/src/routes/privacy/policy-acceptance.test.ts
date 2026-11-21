import assert from "node:assert/strict";
import test from "node:test";
import type { FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { POLICY_V1, POLICY_V2, policyDigest } from "../../../../../packages/policy/src/version.ts";
import { POLICY_PURPOSE_AUTHORITY_SQL, POLICY_PURPOSE_CLOCK_SQL } from "../../../../../packages/domain/auth/src/policy-purpose.ts";
import { policyAcceptanceRequest } from "./policy-acceptance.ts";

const id = (n: number) => "abcdef00-0000-4000-8000-" + String(n).padStart(12, "0");
const now = "2026-11-20T16:00:00Z";
const current = { version: 2, digest: policyDigest(POLICY_V2) };
const successor = { ...POLICY_V2, version: 3, predecessor_digest: current.digest };
function fixture() {
  let mayRead = false, defect = "";
  const receipts = new Map<string, { at: string; person: unknown }>();
  let actor = 1, ward = 11, active = true, revoke = false, rollover = false, count = 0;
  let selected = POLICY_V2;
  const identity = () => ({ userId: id(actor + 20), sessionId: id(actor + 30) });
  const pool = { async connect() {
    const staged = new Map(receipts);
    return { release() {}, async query(sql: string, args: unknown[] = []) {
      let rows: unknown[] = [];
      if (sql === "COMMIT") { for (const [key, at] of staged) receipts.set(key, at); }
      else if (sql === "ROLLBACK" || sql === "BEGIN" || sql.includes("seats_set_context")) {}
      else if (sql.includes("seats_lock_current_authority")) rows = [{ locked: true }];
      else if (sql.includes("FROM identity_session")) rows = [{ id: identity().sessionId, user_id: identity().userId, expires_at: "2026-11-20T20:00:00Z" }];
      else if (sql === POLICY_PURPOSE_CLOCK_SQL) rows = [{ observed_at: now }];
      else if (sql === POLICY_PURPOSE_AUTHORITY_SQL) {
        count++;
        if (active && !(revoke && count > 1) && args[2] === id(ward))
          rows = [{ person_id: id(actor), real_person_id: "synthetic-person-" + actor, authority_id: id(actor + 40),
            authority_ref: "fixture", site_administrator: true, authority_revision: "b".repeat(64), authority_epoch: "c".repeat(64),
            valid_until: "2026-11-20T19:00:00Z", session_id: identity().sessionId, user_id: identity().userId, tenant_id: id(ward),
            checked_at: now, isolation: "read committed", actor_role: "seats_app", login_role: "seats_app" }];
      } else if (sql.includes("pg_advisory_xact_lock_shared")) { if (rollover) selected = successor; }
      else if (sql.includes("public.privacy_active_policy")) rows = [{ policy_digest: defect === "digest" ? current.digest : policyDigest(selected), policy_content: selected }];
      else if (sql.includes("FROM public.dispatch_policy_acceptance")) rows = defect === "missing" || args[1] !== current.digest
        ? [] : [{ policy_digest: current.digest, policy_content: POLICY_V2 }];
      else if (sql.includes("INSERT INTO public.privacy_policy_receipt")) {
        const key = args.slice(0, 2).join("/");
        if (!staged.has(key)) staged.set(key, { at: now, person: args[2] });
      } else if (sql.includes("SELECT accepted_at")) {
        const at = staged.get(args.join("/")); if (at) rows = [{ accepted_at: at.at }];
      } else throw new Error("Unexpected SQL " + sql);
      return { rows };
    }};
  }} as unknown as Pool;
  async function call(method: string, body?: unknown, requestedWard = ward) {
    count = 0;
    const request = { method, body, headers: { "x-seats-ward": id(requestedWard) }, server: { seatsAuth: {
      session: async () => identity(), csrfAllows: () => true, currentSession: async () => identity(),
      ward: async () => ({ ok: requestedWard === ward, actor: { tenantId: id(ward), actorId: id(actor), capabilities: mayRead ? ["read-policy"] : [] } }),
    }}} as unknown as FastifyRequest;
    return policyAcceptanceRequest(pool, request);
  }
  return { call, receipts, sameWardOperator() { actor++; }, coordinator() { active = false; mayRead = true; },
    withdrawRead() { mayRead = false; }, badSource(reason: string) { defect = reason; }, switchActor() { actor++; ward++; }, revokeAtWrite() { revoke = true; },
    remove() { active = false; }, changeAtLock() { rollover = true; } };
}
test("read active content, accept, reopen, retry and isolate another operator and ward", async () => {
  const f = fixture();
  const initial = await f.call("GET");
  assert.deepEqual(initial, { status: 200, body: { ...current, rules: POLICY_V2.rules, acceptedAt: null } });
  const accepted = await f.call("POST", current);
  assert.deepEqual(accepted, { status: 200, body: { ...current, rules: POLICY_V2.rules, acceptedAt: now } });
  assert.deepEqual(await f.call("GET"), accepted);
  assert.deepEqual(await f.call("POST", current), accepted);
  assert.equal(f.receipts.size, 1);
  f.switchActor();
  assert.deepEqual(await f.call("GET"), initial);
  assert.deepEqual(await f.call("GET", undefined, 11), { status: 403, body: { error: "unavailable" } });
  assert.deepEqual(await f.call("POST", current), accepted);
  assert.equal(f.receipts.size, 2);
});
test("refuse stale edition, foreign ward, concurrent rollover and removed authority before insert", async () => {
  const f = fixture();
  assert.equal((await f.call("POST", { version: 1, digest: policyDigest(POLICY_V1) })).status, 409);
  assert.equal((await f.call("POST", current, 12)).status, 403);
  f.revokeAtWrite();
  assert.equal((await f.call("POST", current)).status, 403);

  f.remove();
  assert.deepEqual(await f.call("GET"), { status: 403, body: { error: "unavailable" } });
  assert.equal(f.receipts.size, 0);
});

test("same-ward second operator reads original ward acceptance and retry preserves signer", async () => {
  const f = fixture();
  const first = await f.call("POST", current);
  assert.equal(first.status, 200);
  f.sameWardOperator();
  assert.deepEqual(await f.call("GET"), first);
  assert.deepEqual(await f.call("POST", current), first);
  assert.equal(f.receipts.size, 1);
  assert.deepEqual([...f.receipts.values()], [{ at: now, person: id(1) }]);
});

test("ward read capability permits coordinator review only, expires, and cannot cross wards", async () => {
  const f = fixture();
  f.coordinator();
  assert.equal((await f.call("GET")).status, 200);
  const denied = { status: 403, body: { error: "unavailable" } };
  assert.deepEqual(await f.call("POST", current), denied);
  assert.deepEqual(await f.call("GET", undefined, 12), denied);
  f.withdrawRead();
  assert.deepEqual(await f.call("GET"), denied);
  assert.equal(f.receipts.size, 0);
});

test("published synthetic successor starts pending, refuses a racing stale write and keeps both edition receipts", async () => {
  const f = fixture();
  assert.equal((await f.call("POST", current)).status, 200);
  f.changeAtLock();
  assert.deepEqual(await f.call("POST", current), { status: 409, body: { error: "edition-changed" } });
  const edition = { version: successor.version, digest: policyDigest(successor) };
  assert.deepEqual(await f.call("GET"), { status: 200, body: { ...edition, rules: successor.rules, acceptedAt: null } });
  assert.equal(f.receipts.size, 1);
  const accepted = await f.call("POST", edition);
  assert.equal(accepted.status, 200);
  assert.deepEqual(await f.call("GET"), accepted);
  assert.deepEqual(await f.call("POST", edition), accepted);
  assert.equal(f.receipts.size, 2);
});

test("missing approved predecessor or mismatched digest withholds selected content and prevents writes", async () => {
  for (const defect of ["missing", "digest"]) {
    const f = fixture();
    f.changeAtLock();
    f.badSource(defect);
    for (const method of ["GET", "POST"])
      assert.deepEqual(await f.call(method, { version: 3, digest: policyDigest(successor) }),
        { status: 503, body: { error: "unavailable" } });
    assert.equal(f.receipts.size, 0);
  }
});
