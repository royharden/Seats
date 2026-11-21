/** Canonical auth module over scripted SQL only. These tests establish neither
 * private cookie provenance nor PostgreSQL function/role/locking acceptance. */
import assert from "node:assert/strict";
import test from "node:test";
import {types as nodeTypes} from "node:util";
import type { Tx } from "@seats/db";
import { CurrentAuthorityUnavailableError } from "../src/current-purpose.ts";
import { authorizeCurrentPolicyPurpose, recheckCurrentPolicyPurpose, normalizePolicyPurposeScope,
  POLICY_PURPOSE_AUTHORITY_SQL, POLICY_PURPOSE_CLOCK_SQL, type PolicyPurposeScope } from "../src/policy-purpose.ts";
import { observeDatabaseClockBatch } from "../../../shared/src/database-clock.ts";

const id = (n: number) => `abcdef00-0000-4000-8000-${String(n).padStart(12, "0")}`;
const tenant = id(1), person = id(2), authority = id(3), userId = id(4), sessionId = id(5);
const digest = "a".repeat(64), now = "2026-10-18T04:00:00.000001Z";
const read = (): Extract<PolicyPurposeScope, { purpose: "read-policy" }> => ({ tenantId: tenant, purpose: "read-policy" });
const publish = (): Exclude<PolicyPurposeScope, { purpose: "read-policy" }> => ({ tenantId: tenant, purpose: "publish-policy", version: 1, semanticDigest: digest });
function fixture() {
  const state: {
    locked: boolean; live: boolean; source: boolean; sourceCount: number; individual: boolean; link: boolean; active: boolean;
    expires: string; start: unknown; row: Record<string, unknown>; fail: string | null; onLock: (() => void) | null;
    onSource: (() => void) | null; sourceIdentity: { user: string; session: string; tenant: string };
  } = { locked: true, live: true, source: true, sourceCount: 1, individual: true, link: true, active: true,
    expires: "2026-10-18T06:00:00Z", start: now, fail: null, onLock: null, onSource: null,
    sourceIdentity: { user: userId, session: sessionId, tenant },
    row: { person_id: person, real_person_id: "synthetic-real-person-7", authority_id: authority,
      authority_ref: "synthetic-authorized-provision-record-7", site_administrator: true,
      authority_revision: "b".repeat(64), authority_epoch: "c".repeat(64), valid_until: "2026-10-18T05:00:00Z",
      session_id: sessionId, user_id: userId, tenant_id: tenant,
      checked_at: now, isolation: "read committed", actor_role: "seats_app", login_role: "seats_app" } };
  const log: Array<{ sql: string; params: readonly unknown[] }> = [];
  const tx: Tx = { async query<T extends Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
    log.push({ sql, params: [...params] });
    if (state.fail !== null && sql.includes(state.fail)) throw new Error("scripted storage failure (rollback required)");
    let rows: Record<string, unknown>[];
    if (sql.includes("seats_lock_current_authority")) {
      state.onLock?.(); rows = [{ locked: state.locked }];
    } else if (sql.includes("FROM identity_session")) {
      rows = state.live && params[0] === sessionId && params[1] === userId
        ? [{ id: sessionId, user_id: userId, expires_at: state.expires }] : [];
    } else if (sql === POLICY_PURPOSE_CLOCK_SQL) rows = [{ observed_at: state.start }];
    else if (sql === POLICY_PURPOSE_AUTHORITY_SQL) {
      state.onSource?.();
      // This models the fixed SQL function's returned DATA boundary. It does
      // not prove that NEW31 actually enforces its joins or writer mutexes.
      const expected = state.sourceIdentity;
      rows = state.source && state.individual && state.link && state.active && params[0] === expected.session
        && params[1] === expected.user && params[2] === expected.tenant
        ? Array.from({ length: state.sourceCount }, () => ({ ...state.row })) : [];
    } else throw new Error("Unexpected SQL; policy-only authority must never query ward membership or seats");
    return rows as T[];
  } };
  return { tx, state, log, identity: { userId, sessionId } };
}

test("genuine global operator without ward membership receives only policy grant and rechecks actual source", async () => {
  // what_bug_this_catches: config-only operators were required to manufacture a
  // ward AuthorizedContext, or a member fallback silently appointed operators.
  const f = fixture(), result = await authorizeCurrentPolicyPurpose(f.tx, f.identity, read());
  assert.ok(result.ok); assert.equal(Object.hasOwn(result, "actor"), false);
  assert.deepEqual(Object.keys(result.grant).sort(), ["tenantId", "principalId", "purpose", "scope", "realPersonId",
    "authorityId", "authorityRef", "authorityRevision"].sort());
  assert.equal(result.grant.principalId, person); assert.equal(result.grant.authorityId, authority);
  assert.ok(Object.isFrozen(result.grant) && Object.isFrozen(result.grant.scope));
  assert.ok(await recheckCurrentPolicyPurpose(f.tx, result.grant, read()));
  assert.equal(f.log.filter(q => q.sql === POLICY_PURPOSE_AUTHORITY_SQL).length, 2);
  assert.deepEqual(f.log.slice(0, 4).map(q => q.sql.includes("seats_lock_current_authority") ? "lock"
    : q.sql.includes("FROM identity_session") ? "session" : q.sql === POLICY_PURPOSE_CLOCK_SQL ? "clock" : "source"),
  ["lock", "session", "clock", "source"]);
  assert.deepEqual(f.log[3]!.params, [sessionId, userId, tenant]);
  assert.equal(f.log.some(q => /seats_authorize|\bmembership\b|tenant_stream|seats_set_context|seats_policy_actor/.test(q.sql)), false);
  assert.match(POLICY_PURPOSE_AUTHORITY_SQL, /current_user::text AS actor_role,session_user::text AS login_role/);
});

test("canonical mutex refusal, revoked session and wrong original identity cannot reach operator source", async () => {
  // what_bug_this_catches: the operator source is consulted after original
  // server-session validation failed, or the canonical lock is skipped.
  for (const cause of ["mutex", "session", "user", "session id"]) {
    const f = fixture();
    if (cause === "mutex") f.state.locked = false;
    if (cause === "session") f.state.live = false;
    if (cause === "user") f.identity.userId = id(90);
    if (cause === "session id") f.identity.sessionId = id(91);
    assert.equal((await authorizeCurrentPolicyPurpose(f.tx, f.identity, read())).ok, false);
    assert.equal(f.log.some(q => q.sql === POLICY_PURPOSE_AUTHORITY_SQL), false);
  }
  const invalid = fixture(); invalid.identity.userId = "browser-role-flag";
  assert.equal((await authorizeCurrentPolicyPurpose(invalid.tx, invalid.identity, read())).ok, false);
  assert.equal(invalid.log.length, 0);
});

for (const cause of ["absent", "ordinary member", "ambiguous", "shared account", "revoked link", "future or ended role", "wrong source user", "wrong source session", "wrong source tenant"] as const)
test(`operator-only returned-source boundary denies ${cause}`, async () => {
  // what_bug_this_catches: any non-operator or ambiguous source DATA is treated
  // as an operator, with a ward fallback after zero source rows.
  const f = fixture();
  if (cause === "absent") f.state.source = false;
  if (cause === "ordinary member") f.state.row.site_administrator = false;
  if (cause === "ambiguous") f.state.sourceCount = 2;
  if (cause === "shared account") f.state.individual = false;
  if (cause === "revoked link") f.state.link = false;
  if (cause === "future or ended role") f.state.active = false;
  if (cause === "wrong source user") f.state.sourceIdentity.user = id(21);
  if (cause === "wrong source session") f.state.sourceIdentity.session = id(22);
  if (cause === "wrong source tenant") f.state.sourceIdentity.tenant = id(23);
  assert.deepEqual(await authorizeCurrentPolicyPurpose(f.tx, f.identity, read()), { ok: false, family: "forbidden", message: "That is not available." });
  assert.equal(f.log.some(q => q.sql.includes("seats_authorize")), false);
});

for (const [key, value] of [
  ["person_id", "not-a-person"], ["person_id", person.toUpperCase()], ["authority_id", "missing"],
  ["session_id", id(80)], ["user_id", id(81)], ["tenant_id", id(82)],
  ["real_person_id", ""], ["authority_ref", " fabricated "] , ["authority_revision", ""], ["authority_epoch", ""],
  ["site_administrator", "true"], ["actor_role", "postgres"], ["login_role", "postgres"], ["isolation", "repeatable read"],
  ["authority_revision", "invented-counter"], ["authority_epoch", "unsupported-epoch"],
] as const) test(`closed source rejects unsupported ${key}=${value}`, async () => {
  const f = fixture(); f.state.row[key] = value;
  assert.equal((await authorizeCurrentPolicyPurpose(f.tx, f.identity, read())).ok, false);
});
test("closed source rejects missing/extra fields and legacy member-shaped rows", async () => {
  // what_bug_this_catches: accepting old actor/member DTO rows as the new fixed
  // function witness when the dependency contract is absent or unsupported.
  for (const mutate of [(row: Record<string, unknown>) => { delete row.authority_epoch; },
    (row: Record<string, unknown>) => { row.capabilities = ["member", "super-leader"]; },
    (row: Record<string, unknown>) => { row.site_administrator = null; }]) {
    const f = fixture(); mutate(f.state.row);
    assert.equal((await authorizeCurrentPolicyPurpose(f.tx, f.identity, read())).ok, false);
  }
});

test("all four policy actions normalize exactly, positive edition/digest required for changes", async () => {
  const f = fixture();
  for (const purpose of ["publish-policy", "select-policy", "accept-policy-operator"] as const) {
    const scope = { tenantId: tenant.toUpperCase(), purpose, version: 1, semanticDigest: digest };
    const result = await authorizeCurrentPolicyPurpose(f.tx, f.identity, scope); assert.ok(result.ok);
    assert.equal(result.grant.tenantId, tenant); assert.ok(await recheckCurrentPolicyPurpose(f.tx, result.grant, scope));
  }
  assert.deepEqual(normalizePolicyPurposeScope({ purpose: "read-policy", tenantId: tenant }), read());
});
test("scope extras, wrong purpose, missing edition, invalid version/digest and accessor scopes make no SQL reads", async () => {
  // what_bug_this_catches: ignored or mutable caller fields broaden an issued
  // action or permit one edition's grant to write a different policy edition.
  const hidden = Object.defineProperty(read(), "secret", { value: true });
  const accessor = { get tenantId() { return tenant; }, purpose: "read-policy" };
  const invalid: unknown[] = [null, {}, { ...read(), version: undefined }, { ...read(), member: true },
    { ...read(), [Symbol("role")]: true }, hidden, accessor, { ...publish(), version: 0 }, { ...publish(), version: 1.5 },
    { ...publish(), version: Number.MAX_SAFE_INTEGER + 1 }, { ...publish(), semanticDigest: digest.toUpperCase() },
    { ...publish(), semanticDigest: "a".repeat(63) }, { ...publish(), authority: true }, { tenantId: tenant, purpose: "publish-policy" },
    { tenantId: tenant, purpose: "governance-manage" }, { tenantId: tenant, purpose: "accept-policy" }];
  for (const scope of invalid) {
    const f = fixture(); assert.equal((await authorizeCurrentPolicyPurpose(f.tx, f.identity, scope as PolicyPurposeScope)).ok, false);
    assert.equal(f.log.length, 0);
  }
});

test("identity and scope are captured before canonical lock await", async () => {
  // what_bug_this_catches: mutable request objects change original identities or
  // the exact action/edition while waiting for the canonical authority mutex.
  const f = fixture(), scope = publish();
  f.state.onLock = () => { f.identity.userId = id(40); f.identity.sessionId = id(41);
    scope.tenantId = id(42); scope.version = 99; scope.semanticDigest = "d".repeat(64); };
  const result = await authorizeCurrentPolicyPurpose(f.tx, f.identity, scope); assert.ok(result.ok);
  assert.deepEqual(result.grant.scope, publish()); assert.deepEqual(f.log[3]!.params, [sessionId, userId, tenant]);
  f.state.onLock = null;
  assert.ok(await recheckCurrentPolicyPurpose(f.tx, result.grant, publish()));
});
test("cloned, JSON, cross-Tx, query-swap and cross-action/tenant/edition/digest grants cannot recheck", async () => {
  const f = fixture(), scope = publish(), result = await authorizeCurrentPolicyPurpose(f.tx, f.identity, scope); assert.ok(result.ok);
  for (const copy of [{ ...result.grant }, structuredClone(result.grant), JSON.parse(JSON.stringify(result.grant))])
    assert.equal(await recheckCurrentPolicyPurpose(f.tx, copy, scope), false);
  assert.equal(await recheckCurrentPolicyPurpose({ query: f.tx.query }, result.grant, scope), false);
  for (const changed of [{ ...scope, tenantId: id(50) }, { ...scope, purpose: "select-policy" as const },
    { ...scope, version: 2 }, { ...scope, semanticDigest: "d".repeat(64) }, read()])
    assert.equal(await recheckCurrentPolicyPurpose(f.tx, result.grant, changed), false);
  const query = f.tx.query; f.tx.query = async () => [];
  assert.equal(await recheckCurrentPolicyPurpose(f.tx, result.grant, scope), false);
  f.tx.query = query; assert.ok(await recheckCurrentPolicyPurpose(f.tx, result.grant, scope));
});
test("query replacement during source await cannot mint a grant", async () => {
  const f = fixture(); f.state.onSource = () => { f.tx.query = async () => []; };
  assert.equal((await authorizeCurrentPolicyPurpose(f.tx, f.identity, read())).ok, false);
});

for (const key of ["person_id", "real_person_id", "authority_id", "authority_ref", "authority_revision", "authority_epoch", "valid_until", "session expiry"] as const)
test(`current source ${key} changes invalidate original grant`, async () => {
  // what_bug_this_catches: a copied role flag survives identity/link/role/source
  // epoch changes or session replacement instead of rereading actual authority.
  const f = fixture(), result = await authorizeCurrentPolicyPurpose(f.tx, f.identity, read()); assert.ok(result.ok);
  if (key === "person_id" || key === "authority_id") f.state.row[key] = id(60);
  else if (key === "session expiry") f.state.expires = "2026-10-18T07:00:00Z";
  else if (key === "valid_until") f.state.row[key] = "2026-10-18T05:30:00Z";
  else f.state.row[key] = "changed-actual-source";
  assert.equal(await recheckCurrentPolicyPurpose(f.tx, result.grant, read()), false);
});
test("source clocks may advance without changing stable authority; withdrawal and expired session deny", async () => {
  const f = fixture(), result = await authorizeCurrentPolicyPurpose(f.tx, f.identity, read()); assert.ok(result.ok);
  f.state.start = "2026-10-18T04:00:00.000002Z"; f.state.row.checked_at = "2026-10-18T04:00:00.000003Z";
  assert.ok(await recheckCurrentPolicyPurpose(f.tx, result.grant, read()));
  f.state.start = f.state.row.checked_at;
  f.state.source = false; assert.equal(await recheckCurrentPolicyPurpose(f.tx, result.grant, read()), false);
  f.state.source = true; f.state.live = false; assert.equal(await recheckCurrentPolicyPurpose(f.tx, result.grant, read()), false);
});

test("strict microsecond role/session bounds deny equal expiry and final expiry after lock waits", async () => {
  // what_bug_this_catches: Date millisecond rounding accepts an expired operator,
  // or role expiry is replaced with a later session-only approximation.
  for (const validUntil of [now, "2026-10-18T04:00:00.000000Z", "2026-10-18T07:00:00Z"]) {
    const f = fixture(); f.state.row.valid_until = validUntil;
    assert.equal((await authorizeCurrentPolicyPurpose(f.tx, f.identity, read())).ok, false);
  }
  const f = fixture(); f.state.row.valid_until = "2026-10-18T04:00:00.000002Z";
  const result = await authorizeCurrentPolicyPurpose(f.tx, f.identity, read()); assert.ok(result.ok);
  f.state.start = "2026-10-18T04:00:00.000002Z"; f.state.row.checked_at = f.state.start;
  assert.equal(await recheckCurrentPolicyPurpose(f.tx, result.grant, read()), false);
  const session = fixture(); session.state.expires = now;
  assert.equal((await authorizeCurrentPolicyPurpose(session.tx, session.identity, read())).ok, false);
});
for (const invalid of ["2026-02-30T04:00:00Z", "2026-10-18T04:00:00+24:00", "2026-10-18T04:00:00.0000001Z", "infinity", "not-a-clock"])
test(`unsupported precise timestamp denies: ${invalid}`, async () => {
  for (const key of ["valid_until", "checked_at", "session expiry"] as const) {
    const f = fixture(); if (key === "session expiry") f.state.expires = invalid; else f.state.row[key] = invalid;
    assert.equal((await authorizeCurrentPolicyPurpose(f.tx, f.identity, read())).ok, false);
  }
});
test("backward or malformed observed clocks remain sticky across calls and before role/shape denials", async () => {
  // what_bug_this_catches: A002 context/role short circuit discards a high or bad
  // actual DB sample, allowing a later lower clock to bootstrap new authority.
  for (const first of ["malformed", "backward", "wrong role", "extra field"]) {
    const f = fixture();
    if (first === "malformed") f.state.row.checked_at = "invalid-clock";
    if (first === "backward") f.state.row.checked_at = "2026-10-18T04:00:00.000000Z";
    if (first === "wrong role") { f.state.row.actor_role = "postgres"; f.state.row.checked_at = "2026-10-18T04:01:00Z"; }
    if (first === "extra field") { f.state.row.extra = true; f.state.row.checked_at = "2026-10-18T04:01:00Z"; }
    assert.equal((await authorizeCurrentPolicyPurpose(f.tx, f.identity, read())).ok, false);
    delete f.state.row.extra; f.state.row.actor_role = "seats_app"; f.state.row.checked_at = now;
    assert.equal((await authorizeCurrentPolicyPurpose(f.tx, f.identity, read())).ok, false);
  }
  const original = fixture(); assert.ok(observeDatabaseClockBatch(original.tx, ["2026-10-18T04:30:00Z"]));
  assert.equal((await authorizeCurrentPolicyPurpose(original.tx, original.identity, read())).ok, false);
  const independent = fixture(); assert.ok((await authorizeCurrentPolicyPurpose(independent.tx, independent.identity, read())).ok);
});
test("invalid preliminary DB clock is sticky and a final clock after role expiry denies", async () => {
  const f = fixture(); f.state.start = "2026-02-30T04:00:00Z";
  assert.equal((await authorizeCurrentPolicyPurpose(f.tx, f.identity, read())).ok, false);
  f.state.start = now;
  assert.equal((await authorizeCurrentPolicyPurpose(f.tx, f.identity, read())).ok, false);
  const afterWait = fixture(); afterWait.state.row.checked_at = "2026-10-18T05:00:00.000001Z";
  assert.equal((await authorizeCurrentPolicyPurpose(afterWait.tx, afterWait.identity, read())).ok, false);
});

for (const failure of ["seats_lock_current_authority", "FROM identity_session", "policy-purpose:source-start", "seats_read_policy_operator_authority"])
test(`actual SQL failure requires rollback and is not neutral denial: ${failure}`, async () => {
  // what_bug_this_catches: a missing source function/aborted transaction gets
  // retried or converted into false authority, concealing rollback obligation.
  const f = fixture(); f.state.fail = failure;
  await assert.rejects(authorizeCurrentPolicyPurpose(f.tx, f.identity, read()), error =>
    error instanceof CurrentAuthorityUnavailableError && /rollback required/.test(error.message));
  assert.equal(f.log.filter(q => q.sql.includes(failure)).length, 1);
});
test("recheck source SQL failure preserves rollback-required error", async () => {
  const f = fixture(), result = await authorizeCurrentPolicyPurpose(f.tx, f.identity, read()); assert.ok(result.ok);
  f.state.fail = "seats_read_policy_operator_authority";
  await assert.rejects(recheckCurrentPolicyPurpose(f.tx, result.grant, read()), CurrentAuthorityUnavailableError);
});

test("policy recheck ignores query-owned call after actual operator withdrawal",async()=>{
 // what_bug_this_catches: an invocation hook fabricates the prior fixed operator DATA after real authority is withdrawn.
 const f=fixture(),issued=await authorizeCurrentPolicyPurpose(f.tx,f.identity,read());assert.ok(issued.ok);
 f.state.source=false;let hooks=0;
 Object.defineProperty(f.tx.query,"call",{value:async(_self:unknown,sql:string)=>{hooks++;return sql===POLICY_PURPOSE_CLOCK_SQL?[{observed_at:now}]:[{...f.state.row}];}});
 assert.equal(await recheckCurrentPolicyPurpose(f.tx,issued.grant,read()),false);assert.equal(hooks,0);
});
test("policy issuer does not evaluate transaction or identity accessors",async()=>{
 // what_bug_this_catches: initial policy selectors execute caller-owned getters before canonical transport/session validation.
 let getters=0;const f=fixture();
 const tx=Object.defineProperty({},"query",{get(){getters++;return f.tx.query;}}) as Tx;
 assert.equal((await authorizeCurrentPolicyPurpose(tx,f.identity,read())).ok,false);
 const identity=Object.defineProperty({sessionId},"userId",{enumerable:true,get(){getters++;return userId;}}) as typeof f.identity;
 assert.equal((await authorizeCurrentPolicyPurpose(f.tx,identity,read())).ok,false);
 assert.equal(getters,0);assert.equal(f.log.length,0);
});
test("policy scope rejects proxies even after exported detector replacement",()=>{
 // what_bug_this_catches: untrusted scope ownKeys/descriptor traps run before private current operator source validation.
 const original=nodeTypes.isProxy;let traps=0;
 const scope=new Proxy(read(),{ownKeys(target){traps++;return Reflect.ownKeys(target);},getOwnPropertyDescriptor(target,key){traps++;return Reflect.getOwnPropertyDescriptor(target,key);}});
 try{nodeTypes.isProxy=()=>false;assert.equal(normalizePolicyPurposeScope(scope),null);assert.equal(traps,0);}
 finally{nodeTypes.isProxy=original;}
});
