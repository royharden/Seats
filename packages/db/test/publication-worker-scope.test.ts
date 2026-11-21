/** Static migration regression guards only. No PostgreSQL is opened here.
 * Actual LOGIN/definer/RLS/ACL/locking/concurrency/rollback checks remain required
 * on the separately admitted synthetic target before any runtime claim. */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const sql = await readFile(new URL("../migrations/0014_publication_worker_scope.sql", import.meta.url), "utf8");
const live = sql.replace(/--[^\n]*/g, "");
function body(name: string): string {
  const start = live.indexOf(`CREATE FUNCTION public.${name}(`);
  assert.notEqual(start, -1, `missing ${name}`);
  const end = live.indexOf("$body$;", start);
  assert.notEqual(end, -1);
  return live.slice(start, end);
}

test("what_bug_this_catches: worker-only RPC does not accidentally grant a directory/table bypass", () => {
  const grants = [...live.matchAll(/GRANT\s+([^;]*?)\s+TO\s+seats_worker\s*;/g)].map(m => m[1]!);
  assert.equal(grants.length, 3);
  assert.ok(grants.every(g => /^EXECUTE ON FUNCTION public\.seats_(resolve|claim|require)_publication_worker_/.test(g)));
  assert.doesNotMatch(live, /BYPASSRLS\s*;/); // creation uses NOBYPASSRLS
  assert.match(live, /CREATE ROLE seats_publication_worker NOLOGIN NOSUPERUSER NOBYPASSRLS/);
  assert.match(live, /REVOKE ALL ON public\.messaging_worker_lease FROM PUBLIC,seats_app,seats_worker/);
  assert.match(live, /ALTER TABLE public\.messaging_worker_lease FORCE ROW LEVEL SECURITY/);
});

test("definer entry checks actual login rather than impossible current_user=worker predicate", () => {
  const source = body("seats_publication_worker_source");
  assert.match(source, /session_user<>'seats_worker'/);
  assert.match(source, /current_user<>'seats_publication_worker'/);
  assert.match(source, /current_setting\('role',true\)/);
  assert.match(source, /NOT rolsuper AND NOT rolbypassrls/);
  assert.match(source, /current_setting\('transaction_isolation'\)<>'read committed'/);
  for (const name of ["seats_publication_worker_source", "seats_checked_publication_worker_lease"]) {
    assert.match(live, new RegExp(`REVOKE ALL ON FUNCTION public\\.${name}\\([^;]+FROM PUBLIC,seats_app,seats_worker;`));
  }
});

test("what_bug_this_catches: inherited-role/replication drift cannot silently widen the worker or private definer", () => {
  const source = body("seats_publication_worker_source");
  assert.match(live, /r\.rolcreatedb OR r\.rolreplication/);
  assert.match(source, /NOT rolcreaterole AND NOT rolcreatedb AND NOT rolreplication/);
  assert.match(source, /WHERE member=r\.oid/);
  assert.match(source, /rolname=current_user/);
  assert.match(source, /NOT rolreplication AND NOT rolinherit/);
  assert.match(source, /WHERE roleid=r\.oid OR member=r\.oid/);
});

test("what_bug_this_catches: source scope cannot come from queue tenant/person arrays or unlinked assignment IDs", () => {
  const source = body("seats_publication_worker_source");
  assert.match(source, /count\(\*\) FROM public\.domain_outbox WHERE outbox_id=p_source\)<>1/);
  assert.match(source, /p_tenant IS NOT NULL AND p_tenant<>tenant_key/);
  assert.ok(source.indexOf("seats-current-authority-v1") < source.indexOf("FOR SHARE"));
  for (const relation of ["dispatch_publication_notice", "dispatch_notice_assignment", "dispatch_notice_subject", "dispatch_assignment_leg", "dispatch_assignment_person", "dispatch_route", "dispatch_plan"]) {
    assert.ok(source.includes(`public.${relation}`));
  }
  assert.match(source, /payload_assignments IS DISTINCT FROM assignment_ids/);
  assert.match(source, /payload_subjects IS DISTINCT FROM subjects/);
  assert.match(source, /b\.payload->'permittedPersonIds' IS DISTINCT FROM jsonb_build_array\(n\.recipient_person_id::text\)/);
});

test("what_bug_this_catches: lease re-use after source mutation, expiry or revocation cannot pass only a token comparison", () => {
  const checked = body("seats_checked_publication_worker_lease");
  assert.ok(checked.indexOf("seats_publication_worker_source") < checked.indexOf("FOR UPDATE"));
  assert.ok(checked.indexOf("now_at:=clock_timestamp()") > checked.indexOf("FOR UPDATE"));
  for (const condition of ["l.holder_id IS DISTINCT FROM p_holder", "l.lease_token_hash IS DISTINCT FROM p_hash",
    "l.revision IS DISTINCT FROM p_revision", "l.revoked_at IS NOT NULL", "l.lease_until<=now_at",
    "l.source_fingerprint IS DISTINCT FROM s->>'fingerprint'", "to_jsonb(l.about_person_ids) IS DISTINCT FROM s->'about'"]) {
    assert.ok(checked.includes(condition), condition);
  }
  const claim = body("seats_claim_publication_worker_lease");
  assert.match(claim, /target\.revoked_at IS NULL AND target\.lease_until<=clock_timestamp\(\)/);
  assert.match(claim, /target\.source_fingerprint=excluded\.source_fingerprint/);
  assert.match(claim, /clock_timestamp\(\)\+interval '120 seconds'/);
  assert.match(body("seats_require_publication_worker_lease"), /public\.digest\(p_token,'sha256'\)/);
});

test("WSC-F1 source regression: notice expiry after a lease-row wait is checked separately from job ownership", () => {
  const source = body("seats_publication_worker_source");
  const checked = body("seats_checked_publication_worker_lease");
  const claim = body("seats_claim_publication_worker_lease");
  const require = body("seats_require_publication_worker_lease");
  assert.match(source, /'noticeExpiresAt',n\.expires_at/);
  assert.match(checked, /source_expires_at:=\(s->>'noticeExpiresAt'\)::timestamptz/);
  assert.ok(checked.indexOf("now_at:=clock_timestamp()") > checked.indexOf("FOR UPDATE"));
  assert.match(checked, /source_expires_at IS NOT NULL AND now_at>=source_expires_at/);
  assert.match(claim, /s->>'noticeExpiresAt' IS NOT NULL AND now_at>=\(s->>'noticeExpiresAt'\)::timestamptz/);
  assert.match(require, /SELECT n\.expires_at INTO source_expires_at/);
  assert.ok(require.indexOf("now_at:=clock_timestamp()") > require.indexOf("FOR SHARE"));
  assert.match(require, /source_expires_at IS NOT NULL AND now_at>=source_expires_at/);
  // Nullable/non-expiring notices and a future actual expiry are not replaced
  // with a fabricated freshness TTL. Actual E+1 vs lease E+60 requires PG proof.
  assert.match(claim, /clock_timestamp\(\)\+interval '120 seconds'/);
});

test("WSC-F2 source regression: future links hold, same/older historical links remain representable", () => {
  const source = body("seats_publication_worker_source");
  assert.match(source, /AND l\.plan_revision<=p\.plan_revision/);
  assert.match(source, /AND \(l\.plan_revision<>p\.plan_revision OR l\.plan_id=p\.plan_id\)/);
  assert.ok(source.indexOf("l.plan_revision<=p.plan_revision") < source.indexOf("IF jsonb_array_length(linked)"));
  assert.match(source, /jsonb_array_length\(linked\) IS DISTINCT FROM cardinality\(assignment_ids\) THEN RETURN NULL/);
  // <= permits actual older links; the identity test is conditional on equality.
  // The complete stored relation's cardinality prevents silently dropping bad links.
});

test("public result contracts omit token/hash, source fingerprint, contact and raw outbox data", () => {
  for (const name of ["seats_resolve_publication_worker_source", "seats_claim_publication_worker_lease", "seats_require_publication_worker_lease"]) {
    const header = body(name).split("LANGUAGE")[0]!;
    const results = header.split("RETURNS TABLE")[1]!;
    assert.doesNotMatch(results, /lease_token|fingerprint|phone|payload|params/);
  }
});
