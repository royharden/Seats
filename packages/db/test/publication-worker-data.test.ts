/** Static source regressions, not executed PostgreSQL/LOGIN/RLS/ACL/privacy
 * transitions, data completeness, planner integration or runtime evidence. */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const raw = await readFile(new URL("../migrations/0015_publication_worker_data.sql", import.meta.url), "utf8");
const sql = raw.replace(/--[^\n]*/g, "");
function body(name: string) {
  const start = sql.indexOf(`CREATE FUNCTION public.${name}(`);
  const end = sql.indexOf("$body$;", start);
  assert.ok(start >= 0 && end > start);
  return sql.slice(start, end);
}
const origin = body("seats_read_publication_origin");
const facts = body("seats_read_publication_recipient_facts");

test("what_bug_this_catches: DATA additions grant exactly two fixed worker RPCs, never canonical tables", () => {
  const grants = [...sql.matchAll(/GRANT\s+([^;]+)\s+TO\s+seats_worker\s*;/g)].map(m => m[1]!);
  assert.equal(grants.length, 2);
  for (const g of grants) assert.match(g, /^EXECUTE ON FUNCTION public\.seats_read_publication_(origin|recipient_facts)\(uuid,uuid,uuid,text,text,bigint\)$/);
  for (const name of ["seats_read_publication_origin", "seats_read_publication_recipient_facts"]) {
    assert.match(sql, new RegExp(`ALTER FUNCTION public\\.${name}\\([^;]+OWNER TO seats_publication_worker;`));
    assert.match(sql, new RegExp(`REVOKE ALL ON FUNCTION public\\.${name}\\([^;]+FROM PUBLIC,seats_app;`));
    assert.match(body(name), /SECURITY DEFINER SET search_path=pg_catalog,pg_temp/);
  }
  assert.doesNotMatch(sql, /\bBYPASSRLS\b|\bCREATE ROLE\b|\bDISABLE ROW LEVEL SECURITY\b/);
});

test("both DATA entries re-enter actual canonical lease6 before data and after awaited source work", () => {
  for (const section of [origin, facts]) {
    assert.equal([...section.matchAll(/public\.seats_checked_publication_worker_lease\(/g)].length, 2);
    assert.ok(section.indexOf("seats_checked_publication_worker_lease") < section.indexOf("SELECT stored_notice"));
    assert.ok(section.lastIndexOf("seats_checked_publication_worker_lease") < section.lastIndexOf("now_at:=clock_timestamp()"));
    assert.ok(section.lastIndexOf("now_at:=clock_timestamp()") < section.indexOf("RETURN QUERY"));
    assert.match(section, /current_l\.revision<>l\.revision/);
    assert.match(section, /current_l\.lease_until<>l\.lease_until/);
    assert.match(section, /now_at>=l\.lease_until/);
    assert.match(section, /public\.digest\(p_token,'sha256'\)/);
  }
});

test("what_bug_this_catches: an absent independent change-class/revision witness is held rather than copied from payload", () => {
  assert.match(origin, /n\.purpose='changed_assignment' OR l\.change_class IS NOT NULL/);
  assert.match(origin, /b\.payload->>'occurrenceRevision' IS DISTINCT FROM q\.occurrence_revision::text THEN RETURN/);
  const stored = origin.slice(origin.indexOf("notice:=jsonb_build_object"), origin.indexOf("outbox_notice:=jsonb_build_object"));
  assert.match(stored, /'occurrenceRevision',q\.occurrence_revision::text/);
  assert.match(stored, /'changeClass',NULL/);
  assert.doesNotMatch(stored, /b\.payload/);
  assert.match(origin, /notice IS DISTINCT FROM outbox_notice THEN RETURN/);
});

test("origin is a closed metadata/display projection with actual link and subject identities", () => {
  assert.doesNotMatch(origin, /public\.contact_point|public\.text_consent|'phone'|'address'|'birthDate'/);
  assert.match(origin, /FROM public\.dispatch_notice_assignment x/);
  assert.match(origin, /public\.dispatch_assignment_person ap/);
  assert.match(origin, /unnest\(l\.about_person_ids\|\|drivers\)/);
  assert.match(origin, /x\.tenant_id=l\.tenant_id AND x\.source_outbox_id=l\.job_id/);
  assert.match(origin, /jsonb_array_length\(profiles\) IS DISTINCT FROM cardinality\(profile_ids\)/);
  assert.match(origin, /param_keys IS DISTINCT FROM ARRAY\['firstNames','leg','signInUrl','stops'\]/);
  assert.match(origin, /param_keys IS DISTINCT FROM ARRAY\['driverFirstName','leg','readyWindow','vehicle'\]/);
  assert.doesNotMatch(origin, /'outboxNotice',b\.payload|'notice',to_jsonb\(n\)|'profiles',to_jsonb/);
});

test("what_bug_this_catches: selected recipient DATA cannot expand into a ward directory", () => {
  assert.match(facts, /subject_ids:=CASE WHEN l\.recipient_audience='driver' THEN ARRAY\[l\.recipient_person_id\] ELSE l\.about_person_ids END/);
  assert.match(facts, /'kind','selected-recipient','personId',l\.recipient_person_id::text/);
  assert.match(facts, /g\.adult_id=l\.recipient_person_id/);
  assert.match(facts, /x\.person_id=l\.recipient_person_id/);
  assert.match(facts, /'texts',jsonb_build_array\(jsonb_build_object\('personId',l\.recipient_person_id::text,'phone',c\.value,'consent',t\.state\)\)/);
  assert.doesNotMatch(facts, /'kind','all'|'receiving'|'allowed'|'eligible'/);
  assert.doesNotMatch(facts, /age\(|extract\(year|clock_timestamp\(\)\+interval/);
});

test("what_bug_this_catches: contact ambiguity or epoch rotation returns before a new phone is projected", () => {
  assert.match(facts, /ORDER BY \(x\.state='verified'\) DESC,x\.sign_in DESC,x\.created_at DESC LIMIT 1/);
  assert.match(facts, /contact_ties<>1/);
  for (const check of ["c.revision::text IS DISTINCT FROM n.contact_revision", "t.revision::text IS DISTINCT FROM n.consent_revision", "member_revision::text IS DISTINCT FROM n.recipient_authority_revision"]) {
    assert.ok(facts.indexOf(check) < facts.indexOf("'phone',c.value"));
  }
  assert.match(facts, /x\.phone=c\.value FOR SHARE/);
});

test("raw current guardian/household/history data preserves the canonical planner boundary", () => {
  assert.match(facts, /g\.state IN \('accepted','removed','disputed'\)/);
  assert.match(facts, /g\.state IN \('removed','disputed'\) AND g\.accepted_at IS NOT NULL/);
  assert.match(facts, /subject_household IS NOT NULL AND subject_household=recipient_household/);
  assert.match(facts, /'guardianHistory',jsonb_build_object\('accepted',accepted,'pastAcceptance',past_accepted\)/);
  assert.match(facts, /'birthDate',to_char\(x\.birth_date,'YYYY-MM-DD'\)/);
  assert.doesNotMatch(facts, /CASE WHEN.*birth_date.*THEN|THEN 'receiving'/);
});

test("what_bug_this_catches: expiry or ward-date rollover after source waits cannot produce a stale facts frame", () => {
  assert.match(facts, /now_at<before_at OR now_at>=l\.lease_until/);
  assert.match(facts, /to_char\(\(now_at AT TIME ZONE zone\)::date,'YYYY-MM-DD'\)<>on_date/);
  assert.match(facts, /l\.revision,l\.lease_until,now_at,c\.revision::text,t\.revision::text,member_revision::text,on_date,zone,frame/);
  assert.doesNotMatch(facts, /EXCEPTION WHEN|COALESCE\([^\n]*'given'/i);
});

test("WSC-F1 dependent DATA regression: final actual clock also fences the locked notice deadline", () => {
  for (const section of [origin, facts]) {
    assert.match(section, /n\.expires_at IS NOT NULL AND now_at>=n\.expires_at/);
    assert.ok(section.indexOf("n.expires_at IS NOT NULL") > section.lastIndexOf("now_at:=clock_timestamp()"));
    assert.ok(section.indexOf("n.expires_at IS NOT NULL") < section.indexOf("RETURN QUERY"));
  }
});
