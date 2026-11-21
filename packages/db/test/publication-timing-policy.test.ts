/** Source-contract checks only: no PostgreSQL parsing, migration or RLS execution. */
import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
const migration=readFileSync(new URL("../migrations/0018_publication_timing_policy.sql",import.meta.url),"utf8");
const sql=migration.replace(/--[^\n]*/g,"");
const schema13=readFileSync(new URL("../migrations/0013_driver_publication_storage.sql",import.meta.url),"utf8");

test("timing18 extends only the existing context with an absent legacy tuple",()=>{
 assert.match(sql,/ALTER TABLE public\.dispatch_planning_context/);
 assert.equal((sql.match(/ADD COLUMN/g)??[]).length,9);
 assert.doesNotMatch(sql,/\b(?:CREATE|INSERT|UPDATE|DELETE|DEFAULT|NOT NULL|GRANT|REVOKE|ROLE|POLICY|DISABLE|ENABLE|NO FORCE)\b/i);
 for(const name of ["timing_policy_revision","timing_policy_source_ref","timing_policy_authority_ref","timing_policy_qualification"])
  assert.match(sql,new RegExp(`ADD COLUMN ${name} text`));
 assert.match(sql,/num_nonnulls\([\s\S]*?\)=0/);
 assert.match(sql,/num_nonnulls\([\s\S]*?\)=9/);
});

test("timing18 requires explicit provenance, bounded integer durations and a positive safe window",()=>{
 for(const name of ["timing_policy_revision","timing_policy_source_ref","timing_policy_authority_ref"])
  assert.ok(sql.includes(`btrim(${name})<>''`),name);
 assert.match(sql,/timing_policy_qualification IN \('synthetic-fixture','accepted-configuration'\)/);
 for(const name of ["timing_ready_before_ms","timing_ready_after_ms","timing_validity_grace_ms"]){
  assert.ok(sql.includes(`ADD COLUMN ${name} bigint`));assert.ok(sql.includes(`${name} BETWEEN 0 AND 9007199254740991`));
 }
 assert.match(sql,/timing_ready_before_ms::numeric\+timing_ready_after_ms::numeric BETWEEN 1 AND 9007199254740991/);
});

test("timing18 requires finite strictly ordered absolute bounds and changes no authority boundary",()=>{
 for(const name of ["timing_effective_from","timing_effective_to"]){
  assert.ok(sql.includes(`ADD COLUMN ${name} timestamptz`));assert.ok(sql.includes(`isfinite(${name})`));
 }
 assert.match(sql,/timing_effective_from<timing_effective_to/);
 assert.equal((sql.match(/;/g)??[]).length,1,"one ALTER, no hidden provisioning statements");
 const contextBoundary=schema13.slice(schema13.indexOf("FOREACH name IN ARRAY ARRAY['dispatch_policy_acceptance'"));
 assert.match(contextBoundary,/dispatch_planning_context/);
 assert.match(contextBoundary,/ALTER TABLE %I FORCE ROW LEVEL SECURITY/);
 assert.match(contextBoundary,/GRANT SELECT ON %I TO seats_app/);
});
