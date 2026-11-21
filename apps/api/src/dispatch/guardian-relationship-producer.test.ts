import assert from "node:assert/strict";
import {test} from "node:test";
import {readFileSync} from "node:fs";
import {DatabaseSync} from "node:sqlite";
import type {PublicationTx} from "../../../../packages/domain/dispatch/src/publication-sql.ts";
import {completeGuardianReview, readGuardianPosition} from "./guardian-relationship-producer.ts";

const sql=readFileSync(new URL("../../../../packages/domain/dispatch/sql/proposed-first-sunday-guardian.sql",import.meta.url),"utf8");
const s={tenantId:"ward",occurrenceId:"sun",coverageId:"coverage",riderId:"a",driverId:"b",
  bindingId:"guardian",graphRevision:"7",reviewRef:"review"};
function body(start:string) {
  const offset=sql.indexOf(start); assert.notEqual(offset,-1);
  const end=sql.indexOf("$$;",offset); assert.notEqual(end,-1);
  return sql.slice(offset,end).trim();
}
test("guardian head selects the bound login, exact ward, oriented pair, witness and graph epoch",async()=>{
  const db=new DatabaseSync(":memory:");
  try{
    db.exec(`ATTACH ':memory:' AS public;
      CREATE TABLE public.dispatch_guardian_capture(tenant_id,binding_id,low_id,high_id,position INTEGER,event_id);
      CREATE TABLE public.dispatch_pair_producer(tenant_id,binding_id,domain,producer_login,revoked_at);
      CREATE TABLE public.dispatch_fixture_pair_witness(tenant_id,occurrence_id,coverage_id,rider_id,driver_id,graph_revision,guardian_review_ref,revoked_at,effective_from,effective_until);
      CREATE TABLE public.dispatch_fixture_graph_epoch(tenant_id,revision);
      INSERT INTO public.dispatch_guardian_capture VALUES ('ward','guardian','a','b',1,'edition');
      INSERT INTO public.dispatch_pair_producer VALUES ('ward','guardian','guardian','producer',NULL);
      INSERT INTO public.dispatch_fixture_pair_witness VALUES ('ward','sun','coverage','a','b','7','review',NULL,1,3);
      INSERT INTO public.dispatch_fixture_graph_epoch VALUES ('ward','7');`);
    db.function("clock_timestamp",()=>2);
    let login="producer";
    db.function("login",()=>login);
    db.function("setting",(key)=>key==="seats.tenant_id"?"ward":"read committed");
    const select=body("SELECT c.position::text,c.event_id::text")
      .replace("c.position::text,c.event_id::text","CAST(c.position AS TEXT) AS accepted_position,c.event_id AS source_edition")
      .replaceAll("ward::text","ward").replaceAll("session_user","login()")
      .replaceAll("current_setting('seats.tenant_id',true)","setting('seats.tenant_id')").replaceAll("current_setting(","setting(")
      .replaceAll("least(","min(").replaceAll("greatest(","max(")
      .replace(/\b(ward|occ|coverage|rider|driver|binding|graph|review)\b/g,"$$$1");
    const tx={async query(_q:string,v:string[]){
      const [ward,occ,coverage,rider,driver,binding,graph,review]=v as [string,string,string,string,string,string,string,string];
      return db.prepare(select).all({ward,occ,coverage,rider,driver,binding,graph,review});
    }} as unknown as PublicationTx;
    assert.deepEqual(await readGuardianPosition(tx,s),{acceptedPosition:"1",sourceEdition:"edition"});
    for(const wrong of [{tenantId:"foreign"},{driverId:"other"},{riderId:"b",driverId:"a"},{graphRevision:"8"},{reviewRef:"other"}])
      assert.equal(await readGuardianPosition(tx,{...s,...wrong}),null);
    login="seats_app";assert.equal(await readGuardianPosition(tx,s),null);
  } finally {db.close();}
});
test("authoritative snapshot excludes closed and foreign links, holds proposals and disputes",()=>{
  const db=new DatabaseSync(":memory:");
  try{
    db.exec(`ATTACH ':memory:' AS public; CREATE TABLE public.guardian_link(tenant_id,adult_id,minor_id,link_id,state,accepted_at,ended_at);
    INSERT INTO public.guardian_link VALUES ('ward','b','a','link','accepted',1,NULL),
      ('other','a','b','foreign','disputed',NULL,2),('ward','a','x','otherpair','proposed',NULL,NULL),
      ('ward','a','b','ended','removed',1,2);`);
    const snapshot=body("WITH links AS MATERIALIZED").replace("SELECT FROM links","SELECT 1 FROM links")
      .replace("statement_timestamp()","2").replace("jsonb_agg(","json_group_array(").replace("'[]'::jsonb","'[]'")
      .replace(/\b(ward|low_person|high_person)\b/g,"$$$1");
    const read=()=>Object.values(db.prepare(snapshot).get({ward:"ward",low_person:"a",high_person:"b"})!)[0];
    assert.equal(read(),'["link"]');
    for(const state of ["proposed","disputed"]) {
      db.prepare("UPDATE public.guardian_link SET state=? WHERE link_id='link'").run(state);
      assert.equal(read(),null);
    }
    db.exec("UPDATE public.guardian_link SET state='accepted',accepted_at=3 WHERE link_id='link'");
    assert.equal(read(),null);
  } finally {db.close();}
});
test("completion forwards the reviewed head to the original transaction and propagates refusal",async()=>{
  const position={acceptedPosition:"8",sourceEdition:"reviewed"},refs={riderToDriver:"forward",driverToRider:"reverse"};
  const tx={async query(_q:string,params:readonly unknown[]){
    assert.equal(this,tx);
    assert.deepEqual(params,["ward","sun","coverage","a","b","guardian","8","reviewed","7","review","forward","reverse"]);
    return [{recorded:false}];
  }} as PublicationTx;
  await assert.rejects(completeGuardianReview(tx,s,position,refs),/unavailable/);
});
