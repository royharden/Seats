import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
const migration = readFileSync(new URL("../migrations/0028_entry_verify_provider_binding.sql", import.meta.url), "utf8");
export const VERIFY_BINDING_SQL_CASES = Object.freeze([
  "actual-role-and-target", "forced-RLS-narrow-ACL-FK", "live-challenge-reserve-send", "immutable-original-binding",
  "wrong-claim-denial", "provider-SID-immutable", "canonical-check-claim-once", "invalid-check-new-claim", "approved-check-terminal",
  "worker-denial", "actual-PUBLIC-denial", "expired-challenge-denial", "rollback-preserves-original-data", "provider-SID-not-rebound",
]);
interface SqlPorts {
  /** Only the current reviewed sole executor supplies its internally owned role
   * handles behind per-query current source/operation/physical/custody guards.
   * This test module opens no connection and cannot admit an operation. */
  query(role: "owner" | "app" | "worker" | "publicProbe", label: string, sql: string, params?: readonly unknown[]): Promise<Record<string, unknown>[]>;
  record(id: string, value: unknown): void;
  expected: Readonly<{ database: string; oid: string; systemIdentifier: string; ownerRole: string; publicRole?: string }>;
  fixture: Readonly<{ challengeId: string; secondChallengeId: string; claimId: string; secondClaimId: string; thirdClaimId: string }>;
  actualPublicLogin: boolean;
}
/** Actual SQL bodies for a future separately granted installed28 operation.
 * An environment flag/URL is deliberately insufficient to construct this route.
 * Atomic migration apply/rollback is a distinct future migration operation. */
export async function runEntryVerifyBindingSqlControls(ports: SqlPorts) {
  const q = ports.query.bind(ports), results: { id: string; status: string }[] = [];
  for (const value of Object.values(ports.fixture)) assert.match(value, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(new Set(Object.values(ports.fixture)).size, 5);
  async function check(id: string, fn: () => Promise<void>) {
    ports.record(id + ":entered", { required: true }); await fn(); results.push({ id, status: "PASS" }); ports.record(id, { status: "PASS", required: true });
  }
  const baseline = async () => (await q("owner", "original-auth-projection", `SELECT json_build_object(
    'identity',(SELECT md5(coalesce(jsonb_agg(to_jsonb(t) ORDER BY id)::text,'[]')) FROM public.identity_user t),
    'sessions',(SELECT md5(coalesce(jsonb_agg(to_jsonb(t) ORDER BY id)::text,'[]')) FROM public.identity_session t),
    'challenges',(SELECT md5(coalesce(jsonb_agg(to_jsonb(t) ORDER BY challenge_id)::text,'[]')) FROM public.account_entry_challenge t),
    'provider',(SELECT md5(coalesce(jsonb_agg(to_jsonb(t) ORDER BY challenge_id)::text,'[]')) FROM public.entry_verify_provider_binding t)) AS value`))[0]?.value;
  await check(VERIFY_BINDING_SQL_CASES[0]!, async () => {
    for (const [route, login] of [["owner", ports.expected.ownerRole], ["app", "seats_app"], ["worker", "seats_worker"]] as const) {
      const rows = await q(route, "actual-identity", "SELECT current_database()::text AS db,(SELECT oid::text FROM pg_database WHERE datname=current_database()) AS oid,session_user::text AS login,current_user::text AS effective");
      assert.deepEqual(rows, [{ db: ports.expected.database, oid: ports.expected.oid, login, effective: login }]);
    }
    assert.deepEqual(await q("owner", "actual-system", "SELECT system_identifier::text AS id FROM pg_control_system()"), [{ id: ports.expected.systemIdentifier }]);
    for (const route of ["app", "worker"] as const) assert.deepEqual(await q(route, "actual-role-flags", "SELECT rolcanlogin,rolsuper,rolbypassrls,rolreplication,rolcreaterole,rolcreatedb FROM pg_roles WHERE rolname=session_user"),
      [{ rolcanlogin: true, rolsuper: false, rolbypassrls: false, rolreplication: false, rolcreaterole: false, rolcreatedb: false }]);
    if (ports.actualPublicLogin) {
      const role = ports.expected.publicRole; assert.equal(typeof role, "string"); assert.match(role!, /^[a-z][a-z0-9_]{0,62}$/);
      assert.ok(![ports.expected.ownerRole, "seats_app", "seats_worker"].includes(role!));
      assert.deepEqual(await q("publicProbe", "actual-PUBLIC-login", "SELECT current_database()::text AS db,(SELECT oid::text FROM pg_database WHERE datname=current_database()) AS oid,session_user::text AS login,current_user::text AS effective"),
        [{ db: ports.expected.database, oid: ports.expected.oid, login: role, effective: role }]);
      assert.deepEqual(await q("publicProbe", "actual-PUBLIC-role-flags", "SELECT rolcanlogin,rolsuper,rolbypassrls,rolreplication,rolcreaterole,rolcreatedb FROM pg_roles WHERE rolname=session_user"),
        [{ rolcanlogin: true, rolsuper: false, rolbypassrls: false, rolreplication: false, rolcreaterole: false, rolcreatedb: false }]);
    }
  });
  await check(VERIFY_BINDING_SQL_CASES[1]!, async () => {
    assert.deepEqual(await q("owner", "journal-ACL-RLS", `SELECT c.relrowsecurity,c.relforcerowsecurity,
      has_table_privilege('seats_app',c.oid,'SELECT,INSERT,UPDATE') AS app,
      has_table_privilege('seats_app',c.oid,'DELETE') AS app_delete,
      has_table_privilege('seats_worker',c.oid,'SELECT,INSERT,UPDATE,DELETE') AS worker,
      EXISTS(SELECT 1 FROM aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a WHERE a.grantee=0) AS public_acl,
      EXISTS(SELECT 1 FROM pg_constraint f WHERE f.conrelid=c.oid AND f.confrelid='public.account_entry_challenge'::regclass AND f.contype='f' AND f.confdeltype='r') AS parent_fk
      FROM pg_class c WHERE c.oid='public.entry_verify_provider_binding'::regclass`),
    [{ relrowsecurity: true, relforcerowsecurity: true, app: true, app_delete: false, worker: false, public_acl: false, parent_fk: true }]);
  });
  const before = await baseline(); assert.ok(before);
  let primary: unknown = null;
  await q("app", "fixture-BEGIN", "BEGIN ISOLATION LEVEL READ COMMITTED");
  try {
    assert.deepEqual(await q("app", "entry-mutex", "SELECT public.seats_lock_entry_challenges() AS locked"), [{ locked: true }]);
    const f = ports.fixture, account = "AC" + "a".repeat(32), service = "VA" + "b".repeat(32), sid = "VE" + "c".repeat(32);
    const insertChallenge = `INSERT INTO public.account_entry_challenge(challenge_id,flow,normalized_phone,existing_user_id,request_otp,allow_account_creation,
      expires_at,max_attempts,claim_ttl_ms,state,claim_id,claim_until) VALUES($1::uuid,'signup','+12025550123',NULL,true,true,
      clock_timestamp()+interval '5 minutes',3,60000,'delivery-claimed',$2::uuid,clock_timestamp()+interval '1 minute')`;
    const reserve = `INSERT INTO public.entry_verify_provider_binding(challenge_id,binding_sha256,account_sid,service_sid,expires_at,delivery_claim_id,delivery_state,check_state)
      SELECT challenge_id,$2,$3,$4,expires_at,claim_id,'pending','idle' FROM public.account_entry_challenge WHERE challenge_id=$1::uuid`;
    async function denied(label: string, sql: string, params: readonly unknown[], code = "23514") {
      await q("app", label + ":savepoint", "SAVEPOINT deny_case");
      try { await assert.rejects(q("app", label, sql, params), (e: unknown) => !!e && typeof e === "object" && "code" in e && e.code === code); }
      finally { await q("app", label + ":rollback", "ROLLBACK TO SAVEPOINT deny_case"); await q("app", label + ":release", "RELEASE SAVEPOINT deny_case"); }
    }
    await check(VERIFY_BINDING_SQL_CASES[2]!, async () => {
      await q("app", "fixture-original-challenge", insertChallenge, [f.challengeId, f.claimId]);
      await q("app", "reserve-send", reserve, [f.challengeId, "a".repeat(64), account, service]);
      await q("app", "finish-send", "UPDATE public.entry_verify_provider_binding SET delivery_state='sent',verification_sid=$2 WHERE challenge_id=$1::uuid", [f.challengeId, sid]);
    });
    await check(VERIFY_BINDING_SQL_CASES[3]!, () => denied("binding-immutable", "UPDATE public.entry_verify_provider_binding SET binding_sha256=$2 WHERE challenge_id=$1::uuid", [f.challengeId, "b".repeat(64)]));
    await check(VERIFY_BINDING_SQL_CASES[4]!, () => denied("wrong-check-claim", "UPDATE public.entry_verify_provider_binding SET check_state='pending',last_check_claim_id=$2::uuid WHERE challenge_id=$1::uuid", [f.challengeId, f.secondClaimId]));
    await check(VERIFY_BINDING_SQL_CASES[5]!, () => denied("SID-immutable", "UPDATE public.entry_verify_provider_binding SET verification_sid=$2 WHERE challenge_id=$1::uuid", [f.challengeId, "VE" + "d".repeat(32)]));
    await check(VERIFY_BINDING_SQL_CASES[13]!, async () => {
      await q("app", "duplicate-SID:savepoint", "SAVEPOINT duplicate_sid_case");
      try {
        await q("app", "duplicate-SID:challenge", insertChallenge, [f.secondChallengeId, f.thirdClaimId]);
        await q("app", "duplicate-SID:reserve", reserve, [f.secondChallengeId, "b".repeat(64), account, service]);
        await assert.rejects(q("app", "duplicate-SID:finish", "UPDATE public.entry_verify_provider_binding SET delivery_state='sent',verification_sid=$2 WHERE challenge_id=$1::uuid", [f.secondChallengeId, sid]),
          (e: unknown) => !!e && typeof e === "object" && "code" in e && e.code === "23505");
      } finally { await q("app", "duplicate-SID:rollback", "ROLLBACK TO SAVEPOINT duplicate_sid_case"); await q("app", "duplicate-SID:release", "RELEASE SAVEPOINT duplicate_sid_case"); }
    });
    const nextClaim = async (claim: string) => {
      await q("app", "canonical-sent", "UPDATE public.account_entry_challenge SET state='sent',claim_id=NULL,claim_until=NULL WHERE challenge_id=$1::uuid", [f.challengeId]);
      await q("app", "canonical-verification-claim", "UPDATE public.account_entry_challenge SET state='verification-claimed',attempts=attempts+1,claim_id=$2::uuid,claim_until=LEAST(expires_at,clock_timestamp()+interval '1 minute') WHERE challenge_id=$1::uuid", [f.challengeId, claim]);
    };
    await check(VERIFY_BINDING_SQL_CASES[6]!, async () => {
      await nextClaim(f.secondClaimId);
      await q("app", "reserve-check", "UPDATE public.entry_verify_provider_binding SET check_state='pending',last_check_claim_id=$2::uuid WHERE challenge_id=$1::uuid", [f.challengeId, f.secondClaimId]);
      await q("app", "invalid-check", "UPDATE public.entry_verify_provider_binding SET check_state='idle' WHERE challenge_id=$1::uuid", [f.challengeId]);
      await denied("same-canonical-attempt-replay", "UPDATE public.entry_verify_provider_binding SET check_state='pending' WHERE challenge_id=$1::uuid", [f.challengeId]);
    });
    await check(VERIFY_BINDING_SQL_CASES[7]!, async () => { await nextClaim(f.thirdClaimId);
      await q("app", "reserve-new-check", "UPDATE public.entry_verify_provider_binding SET check_state='pending',last_check_claim_id=$2::uuid WHERE challenge_id=$1::uuid", [f.challengeId, f.thirdClaimId]);
      await q("app", "approve-check", "UPDATE public.entry_verify_provider_binding SET check_state='approved' WHERE challenge_id=$1::uuid", [f.challengeId]);
    });
    await check(VERIFY_BINDING_SQL_CASES[8]!, () => denied("approved-replay", "UPDATE public.entry_verify_provider_binding SET check_state='idle' WHERE challenge_id=$1::uuid", [f.challengeId]));
    await check(VERIFY_BINDING_SQL_CASES[11]!, async () => {
      await q("app", "expired-fixture", insertChallenge.replace("clock_timestamp()+interval '5 minutes'", "clock_timestamp()-interval '1 minute'")
        .replace("expires_at,max_attempts", "created_at,expires_at,max_attempts").replace("clock_timestamp()-interval '1 minute',3", "clock_timestamp()-interval '2 minutes',clock_timestamp()-interval '1 minute',3"), [f.secondChallengeId, f.claimId]);
      await denied("expired-reservation", reserve, [f.secondChallengeId, "b".repeat(64), account, service]);
    });
  } catch (error) { primary = error; throw error; }
  finally {
    try { await q("app", "owned-fixture-rollback", "ROLLBACK"); }
    catch (error) { ports.record("rollback-uncertainty", { required: true, status: "UNKNOWN" }); if (!primary) throw error; }
  }
  await check(VERIFY_BINDING_SQL_CASES[9]!, async () => {
    await assert.rejects(q("worker", "worker-journal-denial", "SELECT * FROM public.entry_verify_provider_binding LIMIT 1"), (e: unknown) => !!e && typeof e === "object" && "code" in e && e.code === "42501");
  });
  if (ports.actualPublicLogin) await check(VERIFY_BINDING_SQL_CASES[10]!, async () => {
    await assert.rejects(q("publicProbe", "PUBLIC-journal-denial", "SELECT * FROM public.entry_verify_provider_binding LIMIT 1"), (e: unknown) => !!e && typeof e === "object" && "code" in e && e.code === "42501");
  }); else { results.push({ id: VERIFY_BINDING_SQL_CASES[10]!, status: "NOTRUN" }); ports.record(VERIFY_BINDING_SQL_CASES[10]!, { required: true, status: "NOTRUN", reason: "distinct actual PUBLIC LOGIN route unqualified" }); }
  await check(VERIFY_BINDING_SQL_CASES[12]!, async () => assert.deepEqual(await baseline(), before));
  return { results, runtime_acceptance: false, actual_provider_calls: 0 };
}
test("SQL28 source is additive, private and keeps immutable provider association", () => {
  assert.match(migration, /CREATE TABLE public\.entry_verify_provider_binding/); assert.match(migration, /UNIQUE\(service_sid,verification_sid\)/);
  assert.match(migration, /ON DELETE RESTRICT/); assert.match(migration, /FORCE ROW LEVEL SECURITY/);
  assert.match(migration, /GRANT SELECT,INSERT,UPDATE ON public\.entry_verify_provider_binding TO seats_app/);
  assert.doesNotMatch(migration, /GRANT[^;]*DELETE[^;]*TO seats_app/);
  const columns = migration.slice(migration.indexOf("CREATE TABLE"), migration.indexOf("CREATE FUNCTION"));
  assert.doesNotMatch(columns, /normalized_phone|auth_token|api_key|otp_code|session_token/);
});
test("actual SQL28 case denominator retains PUBLIC and preservation obligations", () => {
  assert.equal(VERIFY_BINDING_SQL_CASES.length, 14); assert.equal(new Set(VERIFY_BINDING_SQL_CASES).size, 14);
  assert.ok(VERIFY_BINDING_SQL_CASES.includes("actual-PUBLIC-denial")); assert.ok(VERIFY_BINDING_SQL_CASES.includes("rollback-preserves-original-data"));
});
/** Real atomic-rollback body for a separately granted missing28 migration check.
 * It never commits schema or opens a driver. Actual apply is another operation. */
export async function runEntryVerifyBindingMigrationRollback(ports: Pick<SqlPorts, "query" | "record" | "expected">) {
  const q = ports.query.bind(ports);
  assert.deepEqual(await q("owner", "actual-migration-owner-target", "SELECT current_database()::text AS db,(SELECT oid::text FROM pg_database WHERE datname=current_database()) AS oid,session_user::text AS login,current_user::text AS effective"),
    [{ db: ports.expected.database, oid: ports.expected.oid, login: ports.expected.ownerRole, effective: ports.expected.ownerRole }]);
  assert.deepEqual(await q("owner", "actual-migration-system", "SELECT system_identifier::text AS id FROM pg_control_system()"), [{ id: ports.expected.systemIdentifier }]);
  const projection = async () => (await q("owner", "preexisting-auth-hashes", `SELECT json_build_object(
    'identity',(SELECT md5(coalesce(jsonb_agg(to_jsonb(t) ORDER BY id)::text,'[]')) FROM public.identity_user t),
    'sessions',(SELECT md5(coalesce(jsonb_agg(to_jsonb(t) ORDER BY id)::text,'[]')) FROM public.identity_session t),
    'challenges',(SELECT md5(coalesce(jsonb_agg(to_jsonb(t) ORDER BY challenge_id)::text,'[]')) FROM public.account_entry_challenge t)) AS value`))[0]?.value;
  assert.deepEqual(await q("owner", "schema28-absent", "SELECT to_regclass('public.entry_verify_provider_binding')::text AS relation"), [{ relation: null }]);
  const before = await projection(); assert.ok(before); let primary: unknown = null;
  await q("owner", "schema28-BEGIN", "BEGIN ISOLATION LEVEL READ COMMITTED");
  try {
    await q("owner", "schema28-migration-body", migration);
    assert.deepEqual(await q("owner", "schema28-created", "SELECT to_regclass('public.entry_verify_provider_binding')::text AS relation"), [{ relation: "entry_verify_provider_binding" }]);
  } catch (error) { primary = error; throw error; }
  finally {
    try { await q("owner", "owned-schema28-ROLLBACK", "ROLLBACK"); }
    catch (error) { ports.record("schema28-rollback-unknown", { status: "UNKNOWN", required: true }); if (!primary) throw error; }
  }
  assert.deepEqual(await q("owner", "schema28-absent-after-rollback", "SELECT to_regclass('public.entry_verify_provider_binding')::text AS relation"), [{ relation: null }]);
  assert.deepEqual(await projection(), before); ports.record("schema28-atomic-rollback", { status: "PASS", required: true });
}
test("actual installed SQL28 role/FK/claim/rollback cases require separate finite operation", { skip: "No current SQL28 execution grant; exported actual bodies await reviewed sole-executor mount." }, () => {});
