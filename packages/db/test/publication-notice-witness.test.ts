/** Source-contract checks only. No executed PostgreSQL, privileges or rollback. */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const raw = await readFile(new URL("../migrations/0017_publication_notice_witness.sql", import.meta.url), "utf8");
const sql = raw.replace(/--[^\n]*/g, "");
const origin = sql.slice(sql.indexOf("CREATE OR REPLACE FUNCTION public.seats_read_publication_origin("));
const stored = origin.slice(origin.indexOf("notice:=jsonb_build_object"), origin.indexOf("outbox_notice:=jsonb_build_object"));

test("what_bug_this_catches: an upgrade fabricates missing historical notice evidence from the outbox", () => {
  assert.match(sql, /ADD COLUMN occurrence_revision integer CHECK \(occurrence_revision >= 1\)/);
  assert.match(sql, /ADD COLUMN change_class text/);
  assert.doesNotMatch(sql, /\bUPDATE\b|\bINSERT\b|\bDELETE\b|\bDEFAULT\b|\bDROP\b|\bTRUNCATE\b/);
  assert.match(sql, /occurrence_revision IS NULL AND change_class IS NULL/);
  assert.match(origin, /IF n\.occurrence_revision IS NULL[\s\S]+?THEN RETURN; END IF;/);
});

test("what_bug_this_catches: invalid class/purpose combinations become independently qualified notices", () => {
  const check = sql.slice(sql.indexOf("ADD CONSTRAINT dispatch_notice_independent_witness"), sql.indexOf("CREATE OR REPLACE"));
  assert.match(check, /occurrence_revision IS NOT NULL/);
  assert.match(check, /purpose='changed_assignment' AND change_class IS NOT NULL/);
  assert.match(check, /change_class IN \('changed_pickup','other_plan_change'\)/);
  assert.match(check, /purpose IN \('assignment','cancellation'\) AND change_class IS NULL/);
});

test("what_bug_this_catches: both origin projections borrow the outbox witness and hide disagreements", () => {
  assert.match(stored, /'occurrenceRevision',n\.occurrence_revision::text/);
  assert.match(stored, /'changeClass',n\.change_class/);
  assert.doesNotMatch(stored, /b\.payload|q\.occurrence_revision|'changeClass',NULL/);
  assert.match(origin, /n\.occurrence_revision IS DISTINCT FROM q\.occurrence_revision/);
  assert.match(origin, /n\.change_class IS DISTINCT FROM l\.change_class/);
  assert.match(origin, /notice IS DISTINCT FROM outbox_notice THEN RETURN/);
  assert.ok(origin.indexOf("notice IS DISTINCT FROM outbox_notice") < origin.indexOf("RETURN QUERY"));
});

test("what_bug_this_catches: installing the witness source expands worker RPC or table access", () => {
  assert.equal([...sql.matchAll(/CREATE OR REPLACE FUNCTION/g)].length, 1);
  assert.doesNotMatch(sql, /CREATE ROLE|BYPASSRLS|DISABLE ROW LEVEL SECURITY|CREATE FUNCTION/);
  assert.match(origin, /SECURITY DEFINER SET search_path=pg_catalog,pg_temp/);
  assert.match(origin, /OWNER TO seats_publication_worker;/);
  assert.match(origin, /REVOKE ALL ON FUNCTION public\.seats_read_publication_origin\(uuid,uuid,uuid,text,text,bigint\) FROM PUBLIC,seats_app;/);
  const grants = [...sql.matchAll(/GRANT\s+([^;]+)\s+TO\s+([^;]+);/g)];
  assert.equal(grants.length, 1);
  assert.equal(grants[0]![2], "seats_worker");
  assert.match(grants[0]![1]!, /^EXECUTE ON FUNCTION public\.seats_read_publication_origin\(uuid,uuid,uuid,text,text,bigint\)$/);
});

test("what_bug_this_catches: a new witness bypasses original lease checks or final notice expiry", () => {
  assert.equal([...origin.matchAll(/public\.seats_checked_publication_worker_lease\(/g)].length, 2);
  assert.ok(origin.indexOf("seats_checked_publication_worker_lease") < origin.indexOf("SELECT stored_notice"));
  assert.match(origin, /current_l\.revision<>l\.revision OR current_l\.lease_until<>l\.lease_until/);
  assert.match(origin, /now_at>=l\.lease_until/);
  assert.match(origin, /n\.expires_at IS NOT NULL AND now_at>=n\.expires_at/);
  assert.ok(origin.lastIndexOf("now_at:=clock_timestamp()") < origin.indexOf("n.expires_at IS NOT NULL"));
  assert.ok(origin.indexOf("n.expires_at IS NOT NULL") < origin.indexOf("RETURN QUERY"));
});

test("what_bug_this_catches: notice17 creates a recipient-directory/phone projection or changes another worker RPC", () => {
  assert.doesNotMatch(origin, /public\.contact_point|public\.text_consent|'phone'|'address'|'birthDate'/);
  assert.doesNotMatch(sql, /FUNCTION public\.seats_read_publication_recipient_facts|0016/);
  assert.match(origin, /x\.tenant_id=l\.tenant_id AND x\.source_outbox_id=l\.job_id/);
  assert.match(origin, /'linkedPlanId',x\.plan_id::text/);
  assert.match(origin, /jsonb_array_length\(assignments\) IS DISTINCT FROM cardinality\(assignment_ids\)/);
});

test("what_bug_this_catches: the assignment-only display whitelist rejects every canonical cancellation", () => {
  const branch = origin.slice(origin.indexOf("IF n.purpose='cancellation' THEN"), origin.indexOf("SELECT array_agg(assignment_id"));
  assert.match(branch, /IF n\.template<>'cancellation' OR n\.params<>'\{\}'::jsonb THEN RETURN; END IF;/);
  const cancellation = branch.slice(0, branch.indexOf("ELSE"));
  assert.doesNotMatch(cancellation, /n\.params->>'leg'|ARRAY\['firstNames'/);
  const assignment = branch.slice(branch.indexOf("ELSE"));
  assert.match(assignment, /param_keys IS DISTINCT FROM ARRAY\['firstNames','leg','signInUrl','stops'\]/);
  assert.match(assignment, /param_keys IS DISTINCT FROM ARRAY\['driverFirstName','leg','readyWindow','vehicle'\]/);
  assert.match(assignment, /n\.params->>'leg' NOT IN \('outbound','return'\)/);
  assert.match(origin, /'direction',a\.direction/);
});
