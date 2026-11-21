import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {DatabaseSync} from "node:sqlite";
import {test} from "node:test";
import {readFirstSundayCoverage} from "./first-sunday-coverage.ts";
import type {PublicationTx} from "../../../../packages/domain/dispatch/src/publication-sql.ts";

const draft=readFileSync(new URL("../../../../packages/domain/dispatch/sql/proposed-first-sunday-reconciliation.sql",import.meta.url),"utf8");
const predicate=draft.match(/CREATE VIEW public\.dispatch_completed_pair_witness WITH \(security_barrier=true\) AS\s+([\s\S]*?);/);
assert.ok(predicate);
function fixture() {
  const db=new DatabaseSync(":memory:");
  db.exec(`ATTACH ':memory:' AS public;
    CREATE TABLE public.dispatch_pair_completion(tenant_id,occurrence_id,coverage_id,graph_revision,domain,binding_id,low_id,high_id,position INTEGER,source_edition);
    CREATE TABLE public.dispatch_pair_producer(tenant_id,domain,binding_id,revoked_at);
    CREATE TABLE public.dispatch_pair_mutation(binding_id,low_id,high_id,position INTEGER,source_edition);
    CREATE VIEW public.done AS ${predicate![1]};`);
  for(const domain of ["guardian","spouse","block"]){
    db.prepare("INSERT INTO public.dispatch_pair_producer VALUES ('ward',?,?,NULL)").run(domain,domain);
    db.prepare("INSERT INTO public.dispatch_pair_mutation VALUES (?,'a','b',1,'edition-1')").run(domain);
    db.prepare("INSERT INTO public.dispatch_pair_completion VALUES ('ward','sun','coverage',7,?,?,'a','b',1,'edition-1')").run(domain,domain);
  }
  return db;
}
const source={tenantId:"ward",fixtureRef:"fixture",authorityRef:"authority",sourceRevision:1};
const key={tenantId:"ward",occurrenceId:"sun",inputVersion:"1"};
const selected={coverageId:"coverage",requestId:"request",offerId:"offer",inputVersion:"1",riderId:"a",driverId:"b"};
const localGraph={service_date:"2026-10-18",rider_birth:"1980-01-01",driver_birth:"1990-01-01",
  contact_decision:"withheld",contact_id:null,blocked:false,spouses:false};
function read(db: DatabaseSync,phase:0|1) {
  const tx={async query(sql:string,args:readonly unknown[]){
    if(sql.includes("pg_advisory_xact_lock_shared")) return [{locked:true}];
    assert.match(sql,/JOIN dispatch_current_fixture_pair/);
    assert.match(sql,/g\.relationship_receipts_current IS TRUE/);
    assert.equal(args[11],phase);
    return db.prepare("SELECT 1 FROM public.done WHERE tenant_id=? AND occurrence_id=? AND coverage_id=? AND graph_revision=7")
      .all(String(args[0]),String(args[1]),String(args[3])).map(()=>localGraph);
  }} as PublicationTx;
  return readFirstSundayCoverage(tx,key,"actor",selected,source,phase);
}
for(const phase of [0,1] as const){
  test(`phase ${phase} observes accepted pending before a local graph change`,async()=>{
    const db=fixture();
    try {
      assert.deepEqual((await read(db,phase))?.relationships,{guardianLinks:[],spouses:[],blocks:[]});
      db.exec("INSERT INTO public.dispatch_pair_mutation VALUES ('block','a','other',2,'other edition')");
      assert.ok(await read(db,phase));
      db.exec("INSERT INTO public.dispatch_pair_mutation VALUES ('block','a','b',2,'accepted pending')");
      assert.equal(await read(db,phase),null);
    } finally {db.close();}
  });
}
test("completion requires three current domains for one witness, scope and edition",()=>{
  for(const mutation of [
    "DELETE FROM public.dispatch_pair_completion WHERE domain='block'",
    "UPDATE public.dispatch_pair_completion SET source_edition='unconfirmed' WHERE domain='spouse'",
    "UPDATE public.dispatch_pair_completion SET occurrence_id='other' WHERE domain='guardian'",
    "UPDATE public.dispatch_pair_completion SET coverage_id='other' WHERE domain='spouse'",
    "UPDATE public.dispatch_pair_completion SET graph_revision=8 WHERE domain='block'",
    "UPDATE public.dispatch_pair_completion SET high_id='other' WHERE domain='guardian'",
    "UPDATE public.dispatch_pair_producer SET revoked_at='now' WHERE domain='spouse'",
    "UPDATE public.dispatch_pair_producer SET tenant_id='foreign' WHERE domain='guardian'",
  ]) {
    const db=fixture();
    try {db.exec(mutation); assert.deepEqual(db.prepare("SELECT * FROM public.done").all(),[],mutation);}
    finally {db.close();}
  }
});

test("guardian acceptance invalidates both publication phases even when the accepted link set stays constant; rollback restores both",async()=>{
  const db=fixture();
  try {
    const guardianDraft=readFileSync(new URL("../../../../packages/domain/dispatch/sql/proposed-first-sunday-guardian.sql",import.meta.url),"utf8");
    // Use the proposed r10 INSERT in an actual SQLite AFTER UPDATE trigger.
    // Bind the PL/pgSQL locals to the fixture row and its next stream position.
    const insert=guardianDraft.match(/INSERT INTO public\.dispatch_pair_mutation\([\s\S]*?;/)?.[0];
    assert.ok(insert);
    const emitted=insert.replace("public.dispatch_pair_mutation","dispatch_pair_mutation")
      .replace("ward,'guardian',binding,least(a,b),greatest(a,b),next_position,event,event::text",
        "NEW.tenant_id,'guardian','guardian',min(NEW.adult_id,NEW.minor_id),max(NEW.adult_id,NEW.minor_id),"+
        "(SELECT max(position)+1 FROM dispatch_pair_mutation WHERE binding_id='guardian' AND low_id='a' AND high_id='b'),'event','event'");
    db.exec(`ALTER TABLE public.dispatch_pair_mutation ADD COLUMN tenant_id;
      ALTER TABLE public.dispatch_pair_mutation ADD COLUMN domain;
      ALTER TABLE public.dispatch_pair_mutation ADD COLUMN event_id;
      CREATE TABLE public.guardian_link (tenant_id,adult_id,minor_id,notices_on INTEGER,state TEXT);
      INSERT INTO public.guardian_link VALUES ('ward','b','a',1,'accepted');
      CREATE TRIGGER public.guardian_changed AFTER UPDATE ON guardian_link BEGIN ${emitted} END;`);
    for (const finish of ["ROLLBACK","COMMIT"]) {
      db.exec("BEGIN");
      db.exec("UPDATE public.guardian_link SET notices_on=0");
      for(const phase of [0,1] as const) assert.equal(await read(db,phase),null);
      db.exec(finish);
      assert.equal(db.prepare("SELECT count(*) AS n FROM public.guardian_link WHERE state='accepted'").get()?.n,1);
      for(const phase of [0,1] as const) assert.equal(Boolean(await read(db,phase)),finish==="ROLLBACK");
    }
  } finally {db.close();}
});
