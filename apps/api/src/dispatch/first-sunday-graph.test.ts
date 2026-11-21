import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
import {DatabaseSync} from "node:sqlite";
import {readFirstSundayCoverage} from "./first-sunday-coverage.ts";
import type {PublicationTx} from "../../../../packages/domain/dispatch/src/publication-sql.ts";

const ddl = readFileSync(new URL("../../../../packages/domain/dispatch/sql/proposed-first-sunday-graph.sql", import.meta.url),"utf8");
// Run the inner relational queries from the actual trigger. Only PL/pgSQL
// NEW parameters are rebound. ARRAY/row comparison and triggers require PG.
function inner(start: string, end: string) {
  const offset = ddl.indexOf(start);
  assert.notEqual(offset,-1);
  const finish = ddl.indexOf(end,offset + start.length);
  assert.notEqual(finish,-1);
  return ddl.slice(offset + start.length,finish).replaceAll("NEW.","$");
}
function fixture() {
  const db = new DatabaseSync(":memory:");
  db.exec(`ATTACH ':memory:' AS public;
    CREATE TABLE public.person_block(tenant_id,block_id,revoked_at);
    CREATE TABLE public.person_block_endpoint(tenant_id,block_id,side,person_id);
    CREATE TABLE public.guardian_link(tenant_id,adult_id,minor_id,link_id,state,ended_at);
    CREATE TABLE public.spouse_pair(tenant_id,left_person_id,right_person_id,confirmed_at);`);
  const args={tenant_id:"a",rider_id:"r",driver_id:"d"};
  function ids(sql:string) {
    return db.prepare(sql).all(args).map(row=>Object.values(row)[0]);
  }
  return {db,ids};
}
test("recorded blocks require opposite endpoints for the selected pair and a live same-ward block",()=>{
  const {db,ids}=fixture();
  try {
    db.exec(`INSERT INTO public.person_block VALUES ('a',1,NULL),('a',2,NULL),('a',3,'revoked'),('b',4,NULL),('a',5,NULL);
      INSERT INTO public.person_block_endpoint VALUES
      ('a',1,'left','d'),('a',1,'right','r'),('a',2,'left','r'),('a',2,'right','x'),
      ('a',3,'left','r'),('a',3,'right','d'),('b',4,'left','r'),('b',4,'right','d'),
      ('a',5,'left','r'),('a',5,'left','d'),('a',5,'right','x');`);
    const sql=inner("SELECT ARRAY(SELECT b.block_id",") INTO canonical_blocks");
    assert.deepEqual(ids("SELECT b.block_id"+sql),[1]);
    const integrity=inner("OR EXISTS(SELECT 1 FROM public.person_block b","<>2)");
    const incomplete=db.prepare("SELECT 1 FROM public.person_block b"+integrity+"<>2");
    assert.deepEqual(incomplete.all({tenant_id:"a"}),[]);
    db.exec("DELETE FROM public.person_block_endpoint WHERE block_id=2 AND side='right'");
    assert.equal(incomplete.all({tenant_id:"a"}).length,1);
  } finally {db.close();}
});
test("recorded guardian and spouse queries cover both directions and exclude foreign or ended facts",()=>{
  const {db,ids}=fixture();
  try {
    db.exec(`INSERT INTO public.guardian_link VALUES ('a','d','r',1,'accepted',NULL),('a','r','d',2,'accepted',NULL),
      ('b','d','r',3,'accepted',NULL),('a','d','r',4,'accepted','ended'),('a','d','r',5,'proposed',NULL);
      INSERT INTO public.spouse_pair VALUES ('b','r','d','past'),('a','x','r','past');`);
    assert.deepEqual(ids("SELECT g.link_id"+inner("SELECT ARRAY(SELECT g.link_id",") INTO canonical_guardians")),[1,2]);
    const spouse="SELECT 1 FROM public.spouse_pair s"+inner("SELECT EXISTS(SELECT 1 FROM public.spouse_pair s",") INTO canonical_spouses");
    assert.deepEqual(ids(spouse),[]);
    db.exec("INSERT INTO public.spouse_pair VALUES ('a','d','r','past')");
    assert.deepEqual(ids(spouse),[1]);
  } finally {db.close();}
});
test("after a graph-lock wait, both publication phases observe the newly current epoch",async()=>{
  for(const phase of [0,1] as const) {
    const key={tenantId:"ward",occurrenceId:"sunday",inputVersion:"1"};
    const scope={tenantId:"ward",sourceRevision:1,authorityRef:"owner",fixtureRef:"fixture"};
    const selected={inputVersion:"1",coverageId:"coverage",requestId:"request",offerId:"offer",riderId:"rider",driverId:"driver"};
    let revision=1;
    const statements:string[]=[];
    const tx={async query(sql:string) {
      statements.push(sql);
      if(sql.includes("pg_advisory_xact_lock_shared")) {
        await Promise.resolve();
        revision++;
        return [{locked:true}];
      }
      assert.match(sql,/JOIN dispatch_current_fixture_pair/);
      assert.equal(revision,2);
      return [];
    }} as PublicationTx;
    assert.equal(await readFirstSundayCoverage(tx,key,"actor",selected,scope,phase),null);
    assert.equal(statements.length,2);
  }
});

test("all admitted graph tables fence writes at statement entry before the epoch row backstop",()=>{
  const guard=inner("CREATE FUNCTION public.dispatch_fixture_before_graph_dml()","RETURN NULL;");
  assert.match(guard,/pg_try_advisory_xact_lock\(hashtextextended\('seats-current-authority-v1'/);
  assert.match(guard,/pg_try_advisory_xact_lock\(hashtextextended\('seats:fixture-graph:'/);
  assert.ok(guard.indexOf("seats-current-authority-v1")<guard.indexOf("seats:fixture-graph:"));
  assert.equal(guard.match(/ERRCODE='55P03'/g)?.length,2);
  const registration=inner("RETURN NULL;","REVOKE ALL ON FUNCTION public.dispatch_fixture_before_graph_dml");
  for(const table of ["guardian_link","people_profile","spouse_pair","person_block","person_block_endpoint",
    "dispatch_fixture_graph_epoch","dispatch_fixture_pair_witness","dispatch_first_sunday_coverage"])
    assert.ok(registration.includes("'"+table+"'"));
  assert.match(registration,/BEFORE INSERT OR UPDATE OR DELETE ON public\.%I FOR EACH STATEMENT/);
  assert.match(ddl,/UPDATE public.dispatch_fixture_graph_epoch SET revision=revision\+1/);
});
test("invoker recorder reads its mapped ward epoch through the restricted view",()=>{
  const view=inner("CREATE VIEW public.dispatch_fixture_recorder_epoch","REVOKE ALL ON public.dispatch_fixture_recorder_epoch");
  assert.match(view,/r.recorder=session_user/);
  assert.match(view,/e.tenant_id::text=current_setting\('seats.tenant_id',true\)/);
  const admit=inner("CREATE FUNCTION public.dispatch_admit_fixture_witness()","CREATE TRIGGER accept_fixture_witness");
  assert.match(admit,/SECURITY INVOKER/);
  assert.match(admit,/FROM public.dispatch_fixture_recorder_epoch e/);
  assert.doesNotMatch(admit,/FROM public.dispatch_fixture_graph_epoch/);
});
