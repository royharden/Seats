/** Source/schema integration checks only. No PostgreSQL execution, LOGIN,
 * RLS/ACL/FK enforcement, rollback, locks, migration or data-preservation proof. */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const ddl = await readFile(new URL("../migrations/0016_driver_progress_observation.sql", import.meta.url), "utf8");
const parent = await readFile(new URL("../migrations/0013_driver_publication_storage.sql", import.meta.url), "utf8");
const core = await readFile(new URL("../../domain/late/src/progress-observation.ts", import.meta.url), "utf8");
const clean = (s: string) => s.replace(/--[^\n]*/g, "");
const names = (s: string) => s.split(",").map(v => v.trim());
function tableBody(source: string, name: string): string {
  const sql = clean(source); const start = sql.indexOf(`CREATE TABLE ${name} (`);
  assert.ok(start >= 0, `missing ${name}`); const open = sql.indexOf("(", start); let depth = 1;
  for (let i = open + 1; i < sql.length; i++) {
    if (sql[i] === "(") depth++;
    if (sql[i] === ")" && --depth === 0) return sql.slice(open + 1, i);
  }
  throw Error(`unterminated ${name}`);
}
function schemaProblems(source: string) {
  const sql = clean(source); const body = tableBody(sql, "driver_progress_observation"); const errors: string[] = [];
  const columns = [...body.matchAll(/^\s*([a-z_]+)\s+(uuid|text|integer|timestamptz)\b/gm)].map(m => m[1]!);
  const append = /INSERT INTO driver_progress_observation\s*\(([^)]+)\)/.exec(core);
  assert.ok(append); const writes = names(append[1]!);
  if (JSON.stringify(columns) !== JSON.stringify(writes)) errors.push("append-columns");
  for (const fk of body.matchAll(/FOREIGN KEY\s*\(([^)]+)\)\s*REFERENCES\s+(\w+)\s*\(([^)]+)\)/g)) {
    const local = names(fk[1]!), referenced = names(fk[3]!); const target = fk[2]!;
    if (local[0] !== "tenant_id" || referenced[0] !== "tenant_id") errors.push("foreign-tenant-scope");
    if (local.some(c => !columns.includes(c))) errors.push("foreign-local-column");
    const referencedBody = tableBody(parent, target);
    const keys = [...referencedBody.matchAll(/(?:PRIMARY KEY|UNIQUE)\s*\(([^)]+)\)/g)].map(m => names(m[1]!));
    if (!keys.some(k => JSON.stringify(k) === JSON.stringify(referenced))) errors.push("foreign-key-not-unique");
    if (local.includes("person_id") && target !== "dispatch_assignment_person") errors.push("subject-profile-scope");
  }
  if (!/FOREIGN KEY\s*\(tenant_id, assignment_id, person_id\)\s*REFERENCES dispatch_assignment_person/.test(body)) errors.push("subject-profile-scope");
  if (!/FOREIGN KEY\s*\(tenant_id, route_id, plan_id, actor_id\)\s*REFERENCES dispatch_route\s*\(tenant_id, route_id, plan_id, driver_person_id\)/.test(body)) errors.push("actor-driver-scope");
  if (!/ENABLE ROW LEVEL SECURITY/.test(sql) || !/FORCE ROW LEVEL SECURITY/.test(sql)
    || /NO FORCE|DISABLE ROW LEVEL SECURITY|BYPASSRLS/.test(sql)) errors.push("force-rls");
  const tenant = "tenant_id = nullif(current_setting('seats.tenant_id', true), '')::uuid";
  if (!sql.includes(`USING (${tenant})`) || !sql.includes(`WITH CHECK (${tenant})`)) errors.push("tenant-policy");
  const grants = [...sql.matchAll(/GRANT\s+([^;]+);/g)].map(m => m[1]!.replace(/\s+/g, " ").trim());
  if (JSON.stringify(grants) !== JSON.stringify(["SELECT, INSERT ON driver_progress_observation TO seats_app"])) errors.push("append-acl");
  if (!/REVOKE ALL ON driver_progress_observation FROM PUBLIC, seats_worker/.test(sql)) errors.push("worker-public-acl");
  if (/ALTER TABLE (?!driver_progress_observation\b)|CREATE (?:FUNCTION|TRIGGER)|REFERENCES\s+membership/.test(sql)) errors.push("unassigned-semantics");
  return errors;
}

// what_bug_this_catches: a plausible additive migration can reference a composite
// key migration13 does not expose, or omit a field the genuine core appends.
test("all genuine append columns and composite references match the current parent schema", () => {
  assert.deepEqual(schemaProblems(ddl), []);
  assert.equal([...clean(ddl).matchAll(/FOREIGN KEY/g)].length, 6);
  for (const [before, after, expected] of [
    ["  input_version integer NOT NULL", "  omitted_input_version integer NOT NULL", "append-columns"],
    ["REFERENCES dispatch_stop (tenant_id, route_id, position)", "REFERENCES dispatch_stop (tenant_id, position, route_id)", "foreign-key-not-unique"],
    ["FOREIGN KEY (tenant_id, route_id, stop_position)", "FOREIGN KEY (route_id, tenant_id, stop_position)", "foreign-tenant-scope"],
    ["FOREIGN KEY (tenant_id, route_id, plan_id, actor_id)", "FOREIGN KEY (tenant_id, route_id, plan_id, person_id)", "actor-driver-scope"],
  ]) {
    assert.ok(schemaProblems(ddl.replace(before!, after!)).includes(expected!), expected!);
  }
});

test("profile-only reported people retain assignment/request scope without becoming members", () => {
  assert.match(clean(parent), /PRIMARY KEY \(tenant_id, assignment_id, person_id\)/);
  assert.match(tableBody(parent, "dispatch_assignment_person"), /REFERENCES request_rider_leg \(tenant_id, request_id, person_id, leg\)/);
  assert.doesNotMatch(clean(ddl), /REFERENCES\s+(membership|identity_user|identity_session)/);
  assert.match(clean(ddl), /kind IN \('arrived', 'departed'\) AND person_id IS NULL/);
  assert.match(clean(ddl), /kind IN \('boarded', 'not_here', 'not_boarded', 'alighted'\) AND person_id IS NOT NULL/);
  const removed = ddl.replace("REFERENCES dispatch_assignment_person (tenant_id, assignment_id, person_id)", "REFERENCES dispatch_assignment_leg (tenant_id, assignment_id, person_id)");
  assert.ok(schemaProblems(removed).includes("subject-profile-scope"));
});

test("stored action set and integer/version bounds agree with genuine core admission", () => {
  const accepted = /const actions:[^=]+?= \[([^\]]+)\]/.exec(core);
  const stored = /kind text NOT NULL CHECK \(kind IN \(([^)]+)\)\)/.exec(clean(ddl));
  assert.ok(accepted && stored);
  const values = (s: string) => [...s.matchAll(/["']([^"']+)["']/g)].map(m => m[1]!).sort();
  assert.deepEqual(values(stored[1]!), values(accepted[1]!));
  assert.match(core, /n >= 0 && n < 2147483647/);
  for (const column of ["stop_position", "input_version"]) assert.ok(clean(ddl).includes(`${column} integer NOT NULL CHECK (${column} >= 0 AND ${column} < 2147483647)`));
  for (const column of ["occurrence_revision", "plan_revision", "progress_version"]) assert.ok(clean(ddl).includes(`${column} integer NOT NULL CHECK (${column} >= 1 AND ${column} < 2147483647)`));
  assert.match(clean(ddl), /direction IN \('outbound', 'return'\)/);
  assert.match(clean(ddl), /authority_revision ~ '\^\[0-9a-f\]\{64\}\$'/);
});

test("history and sequencing retain tenant/occurrence/assignment/route/plan/direction and original receipts", () => {
  const history = /ON driver_progress_observation \(([^)]+)\)/.exec(clean(ddl)); assert.ok(history);
  assert.deepEqual(names(history[1]!), ["tenant_id", "occurrence_id", "assignment_id", "route_id", "plan_id", "direction", "progress_version"]);
  assert.match(core, /assignment_id=\$3::uuid AND route_id=\$4::uuid AND plan_id=\$5::uuid AND direction=\$6/);
  assert.match(clean(ddl), /PRIMARY KEY \(tenant_id, actor_id, command_id\)/);
  assert.match(clean(ddl), /UNIQUE \(tenant_id, occurrence_id, progress_version\)/);
  assert.match(core, /INSERT INTO command_receipt/); assert.match(core, /UPDATE occurrence SET progress_version=progress_version\+1/);
  assert.doesNotMatch(clean(ddl), /CREATE TABLE (?:command_receipt|tenant_stream|occurrence)|INSERT INTO|UPDATE\s|DELETE FROM/);
  assert.match(clean(ddl), /recorded_at timestamptz NOT NULL DEFAULT clock_timestamp\(\) CHECK \(isfinite\(recorded_at\)\)/);
});

// what_bug_this_catches: tenant INSERT checks, FORCE RLS or append-only grants
// can silently disappear while source still parses and all happy reads work.
test("source policy is forced tenant read/insert only and mutation canaries are rejected", () => {
  assert.deepEqual(schemaProblems(ddl), []);
  for (const [before, after, expected] of [
    ["FORCE ROW LEVEL SECURITY", "NO FORCE ROW LEVEL SECURITY", "force-rls"],
    ["WITH CHECK (tenant_id =", "WITH CHECK (actor_id =", "tenant-policy"],
    ["GRANT SELECT, INSERT ON", "GRANT SELECT, INSERT, UPDATE ON", "append-acl"],
    ["FROM PUBLIC, seats_worker", "FROM PUBLIC", "worker-public-acl"],
  ]) {
    const changed = ddl.replace(before!, after!);
    assert.ok(schemaProblems(changed).includes(expected!), expected!);
  }
  assert.doesNotMatch(clean(ddl), /NO FORCE|DISABLE ROW LEVEL SECURITY|BYPASSRLS/);
});
