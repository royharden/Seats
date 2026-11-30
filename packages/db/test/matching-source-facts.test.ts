/** Source checks of migration 0023, then the same rules exercised on a real scratch database beside
 * the stack's own (SEATS_STACK): rollback, typed denials, RLS and grants for the real login roles.
 * The database part runs inside one transaction that is rolled back, then the scratch database is dropped. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { migrate } from "../src/index.ts";
import { ALL_MIGRATION_VERSIONS, createScratchDatabase, migrationsDir, passwords, readFixture, seedWards, snapshotRetained } from "./support.ts";

const migration=await readFile(new URL("../migrations/0023_matching_source_facts.sql",import.meta.url),"utf8");
const sql=migration.replace(/--[^\n]*/g,"");
const tables=["matching_source_revision","matching_request_operation_fact","matching_pickup_place_fact"] as const;

test("source23 adds typed immutable source/request/booked/provider editions without fabricating historical facts",()=>{
  assert.equal((sql.match(/CREATE TABLE /g)??[]).length,3);
  for(const name of tables) assert.ok(sql.includes(`CREATE TABLE public.${name}`));
  assert.match(sql,/REFERENCES public\.identity_user\(id\)/);
  assert.match(sql,/REFERENCES public\.dispatch_request_revision\(tenant_id,request_id,request_version,occurrence_id,pickup_snapshot_id\)/);
  assert.match(sql,/REFERENCES public\.pickup_snapshot\(tenant_id,snapshot_id,person_id\)/);
  assert.match(sql,/REFERENCES public\.matching_source_revision\(tenant_id,source_ref,revision,qualification,occurrence_id,source_input_version,effective_from,effective_to\)/);
  assert.match(sql,/REFERENCES public\.matching_source_revision\(tenant_id,source_ref,revision,packet_digest,occurrence_id\)/);
  assert.doesNotMatch(sql,/\b(?:INSERT INTO|TRUNCATE|DROP|DEFAULT|BACKFILL|SECURITY DEFINER|CREATE ROLE|BYPASSRLS)\b/i);
  assert.doesNotMatch(sql,/\bUPDATE\s+(?:public\.)?(?:ride_request|pickup_snapshot|request_answer|command_receipt|supply_fixture_timing_fact)\b/i);
});

test("what_bug_this_catches: missing/unknown speaker, source expiry or provenance gets a useful false/default",()=>{
  assert.match(sql,/speaker_flag boolean NOT NULL/);assert.match(sql,/standing_review_valid_until timestamptz,/);
  assert.match(sql,/accepted_at<=effective_from AND effective_from<effective_to/);
  assert.match(sql,/provenance_kind IN \('synthetic_fixture','accepted_configuration'\)/);
  assert.match(sql,/\(qualification='synthetic-fixture'\)=\(provenance_kind='synthetic_fixture'\)/);
  assert.match(sql,/provider_result[\s\S]+?IS TRUE/);
  assert.match(sql,/matching_source_revision=source_revision/);
  assert.match(sql,/num_nonnulls\(matching_source_ref,matching_source_revision,matching_packet_digest\) IN \(0,3\)/);
});

test("what_bug_this_catches: source23 grants app/worker provisioning or disables the forced tenant boundary",()=>{
  assert.match(sql,/ENABLE ROW LEVEL SECURITY/);assert.match(sql,/FORCE ROW LEVEL SECURITY/);
  assert.match(sql,/FOR SELECT TO seats_app USING \(tenant_id=NULLIF/);
  assert.match(sql,/REVOKE ALL ON public\.%I FROM PUBLIC,seats_app,seats_worker/);
  assert.match(sql,/GRANT SELECT ON public\.%I TO seats_app/);
  assert.doesNotMatch(sql,/GRANT\s+(?:UPDATE|INSERT|DELETE|ALL)|GRANT[^;]+TO seats_worker|DISABLE ROW LEVEL SECURITY|NO FORCE/);
  assert.match(sql,/SECURITY INVOKER SET search_path=pg_catalog,pg_temp/);
  assert.match(sql,/hashtextextended\('seats-current-authority-v1',0\)/);
});

test("what_bug_this_catches: a revision is overwritten, unrevoked, regressed or made multiply current",()=>{
  assert.match(sql,/CREATE UNIQUE INDEX matching_one_current_request_operation[\s\S]+?WHERE revoked_at IS NULL/);
  assert.match(sql,/CREATE UNIQUE INDEX matching_one_current_booked_place[\s\S]+?WHERE revoked_at IS NULL/);
  assert.match(sql,/to_jsonb\(NEW\)-'revoked_at'/);assert.match(sql,/OLD\.revoked_at IS NOT NULL OR NEW\.revoked_at IS NULL/);
  assert.match(sql,/NEW\.revision<=last_revision/);assert.match(sql,/IF TG_OP='DELETE' THEN RAISE EXCEPTION/);
});

test("installed SQL23: transaction rollback, typed denials, RLS/ACL roles and preserved preexisting data",async()=>{
  const {default:pg}=await import("pg");
  const scratch=await createScratchDatabase("matching_sql23");
  await migrate(scratch.ownerUrl,migrationsDir,await passwords());
  const ownerURL=scratch.ownerUrl,appURL=scratch.appUrl,workerURL=scratch.workerUrl,expectedDb=scratch.name;
  const owner=new pg.Client({connectionString:ownerURL}),app=new pg.Client({connectionString:appURL}),worker=new pg.Client({connectionString:workerURL});
  const identity=`SELECT current_database() AS database,(SELECT oid::text FROM pg_database WHERE datname=current_database()) AS oid,
    session_user::text AS login,current_user::text AS effective,r.rolsuper,r.rolbypassrls,r.rolcanlogin FROM pg_roles r WHERE r.rolname=session_user`;
  const preserved=["ride_request","pickup_snapshot","request_person","request_leg","request_rider_leg","request_answer","dispatch_request_revision",
    "command_receipt","domain_outbox","supply_offer","supply_offer_leg","supply_fixture_timing_fact","occurrence"];
  const fingerprints=async()=>{
    const result:Record<string,string>={};
    for(const name of preserved){const r=await owner.query<{digest:string}>(`SELECT md5(COALESCE(string_agg(row_bytes,'|' ORDER BY row_bytes),'')) AS digest
      FROM (SELECT to_jsonb(t)::text AS row_bytes FROM public.${name} t) x`);result[name]=r.rows[0]!.digest;}
    return result;
  };
  try{
    await owner.connect();await app.connect();await worker.connect();
    for(const [client,role] of [[owner,null],[app,"seats_app"],[worker,"seats_worker"]] as const){const rows=(await client.query(identity)).rows;
      assert.equal(rows.length,1);assert.equal(rows[0].database,expectedDb);assert.equal(rows[0].login,rows[0].effective);
      assert.equal(rows[0].rolcanlogin,true);if(role){assert.equal(rows[0].login,role);assert.equal(rows[0].rolsuper,false);assert.equal(rows[0].rolbypassrls,false);}
      else assert.equal(rows[0].rolsuper,true);}
    const before=await fingerprints();await owner.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    try{
      const existed=(await owner.query("SELECT to_regclass('public.matching_request_operation_fact')::text AS name")).rows[0].name;
      assert.equal(Boolean(existed),true,"every numbered migration is applied, so 0023 is installed");
      for(const table of tables){const rows=(await owner.query(`SELECT relrowsecurity,relforcerowsecurity FROM pg_class WHERE oid=$1::regclass`,[`public.${table}`])).rows;
        assert.equal(rows[0].relrowsecurity,true);assert.equal(rows[0].relforcerowsecurity,true);
        const grants=(await owner.query(`SELECT has_table_privilege('seats_app',$1,'SELECT') AS app_read,
          has_table_privilege('seats_app',$1,'INSERT,UPDATE,DELETE') AS app_write,
          has_table_privilege('seats_worker',$1,'SELECT,INSERT,UPDATE,DELETE') AS worker_access`,[`public.${table}`])).rows[0];
        assert.deepEqual(grants,{app_read:true,app_write:false,worker_access:false});}
      const tenant=randomUUID(),foreignTenant=randomUUID(),person=randomUUID(),foreignPerson=randomUUID(),user=randomUUID(),series=randomUUID(),occurrence=randomUUID(),snapshot=randomUUID(),request=randomUUID();
      const now="2026-10-18T00:00:00.000Z",to="2026-10-18T05:00:00.000Z";
      await owner.query("INSERT INTO person(person_id,display_name,created_at) VALUES($1,'Synthetic SQL23 subject',$3),($2,'Synthetic SQL23 foreign subject',$3)",[person,foreignPerson,now]);
      await owner.query("INSERT INTO tenant(tenant_id,name,timezone) VALUES($1,'SQL23 synthetic','UTC'),($2,'SQL23 foreign synthetic','UTC')",[tenant,foreignTenant]);
      await owner.query("INSERT INTO membership(tenant_id,person_id,capabilities) VALUES($1,$3,ARRAY['member']),($2,$4,ARRAY['member'])",[tenant,foreignTenant,person,foreignPerson]);
      await owner.query("INSERT INTO people_profile(tenant_id,person_id,given_name,sex,car_seat_need,account_state,created_by,created_at) VALUES($1,$3,'SQL23','unspecified','unknown','claimed',$3,$5),($2,$4,'Other','unspecified','unknown','claimed',$4,$5)",[tenant,foreignTenant,person,foreignPerson,now]);
      await owner.query("INSERT INTO identity_user(id,name,email,email_verified) VALUES($1,'SQL23 synthetic',$2,false)",[user,`sql23-${user}@example.invalid`]);
      await owner.query("INSERT INTO event_series(tenant_id,series_id,label,start_local,duration_minutes,venue,effective_from,version) VALUES($1,$2,'Synthetic SQL23','03:00',60,'Synthetic venue','2026-10-18',1)",[tenant,series]);
      await owner.query("INSERT INTO occurrence(tenant_id,occurrence_id,series_id,local_date,start_local,venue,status,revision) VALUES($1,$2,$3,'2026-10-18','03:00','Synthetic venue','scheduled',1)",[tenant,occurrence,series]);
      await owner.query("INSERT INTO pickup_snapshot(tenant_id,snapshot_id,person_id,address_line,source,created_at) VALUES($1,$2,$3,'Synthetic immutable pickup','entered',$4)",[tenant,snapshot,person,now]);
      await owner.query("INSERT INTO ride_request(tenant_id,request_id,occurrence_id,requested_by,pickup_snapshot_id,confirmation_phase,version,occurrence_revision,created_command_id,received_at,created_at) VALUES($1,$2,$3,$4,$5,'in_window',1,1,$6,$7,$7)",[tenant,request,occurrence,person,snapshot,randomUUID(),now]);
      await owner.query("INSERT INTO dispatch_request_revision(tenant_id,request_id,request_version,occurrence_id,pickup_snapshot_id,captured_at) VALUES($1,$2,1,$3,$4,$5)",[tenant,request,occurrence,snapshot,now]);
      const sourceSQL=`INSERT INTO matching_source_revision(tenant_id,source_ref,revision,occurrence_id,occurrence_revision,source_input_version,qualification,
        provenance_kind,provenance_ref,packet_digest,operation_authority_ref,accepted_by,accepted_at,acceptance_authority_ref,effective_from,effective_to)
        VALUES($1,$2,$3,$4,1,1,'synthetic-fixture','synthetic_fixture','Synthetic SQL23 provenance',$5,'Explicit later operation',$6,$7,'Synthetic test only',$7,$8)`;
      await owner.query(sourceSQL,[tenant,"operation",1,occurrence,"a".repeat(64),user,now,to]);
      await owner.query(sourceSQL,[tenant,"place",1,occurrence,"a".repeat(64),user,now,to]);
      const opSQL=`INSERT INTO matching_request_operation_fact(tenant_id,request_id,request_version,occurrence_id,pickup_snapshot_id,subject_person_id,
        revision,source_ref,qualification,source_input_version,effective_from,effective_to,speaker_flag)
        VALUES($1,$2,$3,$4,$5,$6,1,'operation','synthetic-fixture',1,$7,$8,false)`;
      const opArgs=[tenant,request,1,occurrence,snapshot,person,now,to];await owner.query(opSQL,opArgs);
      await owner.query(`INSERT INTO matching_pickup_place_fact(tenant_id,pickup_snapshot_id,subject_person_id,request_id,request_version,occurrence_id,
        revision,source_ref,qualification,source_input_version,snapshot_digest,place_id,place_revision,precision,confirmed_at,provider_result,effective_from,effective_to)
        VALUES($1,$2,$3,$4,1,$5,1,'place','synthetic-fixture',1,$6,'Synthetic place',1,'exact',$7,$8::jsonb,$7,$9)`,
        [tenant,snapshot,person,request,occurrence,"b".repeat(64),now,JSON.stringify({schema:"seats.booked-pickup-place.v1",selectedCandidateId:"synthetic",geocode:{}}),to]);
      const denied=async(command:string,args:unknown[],code:string)=>{await owner.query("SAVEPOINT denial");
        try{await assert.rejects(owner.query(command,args),(e:unknown)=>!!e&&typeof e==="object"&&"code" in e&&e.code===code);}
        finally{await owner.query("ROLLBACK TO SAVEPOINT denial");await owner.query("RELEASE SAVEPOINT denial");}};
      // Use different object identities so uniqueness/revision guards cannot
      // accidentally masquerade as a successful typed-FK denial.
      await denied(opSQL,[foreignTenant,request,1,occurrence,snapshot,person,now,to],"23503");
      await denied(opSQL,[tenant,request,2,occurrence,snapshot,person,now,to],"23503");
      await owner.query("INSERT INTO dispatch_request_revision(tenant_id,request_id,request_version,occurrence_id,pickup_snapshot_id,captured_at) VALUES($1,$2,2,$3,$4,$5)",[tenant,request,occurrence,snapshot,now]);
      await denied(opSQL,[tenant,request,2,occurrence,snapshot,foreignPerson,now,to],"23503");
      await denied(opSQL,[tenant,request,2,occurrence,snapshot,person,now,"2026-10-18T04:00:00.000Z"],"23503");
      await denied(opSQL.replace("false)","NULL)"),[tenant,request,2,occurrence,snapshot,person,now,to],"23502");
      await owner.query(sourceSQL,[tenant,"operation",2,occurrence,"d".repeat(64),user,now,to]);
      await denied(opSQL.replace("$6,1,'operation'","$6,2,'operation'"),opArgs,"23505");
      await denied(`UPDATE matching_request_operation_fact SET speaker_flag=true WHERE tenant_id=$1`,[tenant],"23514");
      await denied(`DELETE FROM matching_pickup_place_fact WHERE tenant_id=$1`,[tenant],"23514");
      await denied(`UPDATE matching_source_revision SET provenance_ref='changed' WHERE tenant_id=$1`,[tenant],"23514");
      await denied(`INSERT INTO matching_source_revision(tenant_id,source_ref,revision,occurrence_id,occurrence_revision,source_input_version,qualification,
        provenance_kind,provenance_ref,packet_digest,operation_authority_ref,accepted_by,accepted_at,acceptance_authority_ref,effective_from,effective_to)
        VALUES($1,'invalid-expiry',1,$2,1,1,'synthetic-fixture','synthetic_fixture','synthetic',$3,'operation',$4,$5,'authority',$5,$5)`,[tenant,occurrence,"c".repeat(64),user,now],"23514");
      await owner.query("SET LOCAL ROLE seats_app");await owner.query("SELECT set_config('seats.tenant_id',$1,true)",[tenant]);
      assert.equal((await owner.query("SELECT count(*)::int AS n FROM matching_request_operation_fact")).rows[0].n,1);
      await owner.query("SELECT set_config('seats.tenant_id',$1,true)",[foreignTenant]);
      assert.equal((await owner.query("SELECT count(*)::int AS n FROM matching_request_operation_fact")).rows[0].n,0);
      await denied("INSERT INTO matching_request_operation_fact DEFAULT VALUES",[],"42501");
      await denied("UPDATE matching_pickup_place_fact SET revoked_at=clock_timestamp()",[],"42501");
      await owner.query("RESET ROLE");await owner.query("SET LOCAL ROLE seats_worker");
      await denied("SELECT * FROM matching_request_operation_fact",[],"42501");await owner.query("RESET ROLE");
      await owner.query("UPDATE matching_request_operation_fact SET revoked_at=$2 WHERE tenant_id=$1",[tenant,"2026-10-18T01:00:00.000Z"]);
      await denied("UPDATE matching_request_operation_fact SET revoked_at=NULL WHERE tenant_id=$1",[tenant],"23514");
      await denied(opSQL,opArgs,"23514");
    }finally{await owner.query("ROLLBACK");}
    assert.deepEqual(await fingerprints(),before,"all preexisting request/snapshot/receipt/outbox/supply/occurrence bytes survived rollback");
  }finally{await Promise.allSettled([owner.end(),app.end(),worker.end()]);await scratch.drop();}
});

test("0023 DDL rolls back on a populated database migrated through 0021", async () => {
  const { default: pg } = await import("pg");
  const scratch = await createScratchDatabase("matching_sql23_upgrade");
  const owner = new pg.Client({ connectionString: scratch.ownerUrl });
  try {
    const prefix = ALL_MIGRATION_VERSIONS.filter(version => version < "0023");
    await migrate(scratch.ownerUrl, migrationsDir, await passwords(), prefix);
    await seedWards(scratch.ownerUrl, await readFixture(), "2026-10-18T00:00:00Z");
    const retained = ["tenant", "person", "membership"];
    const before = await snapshotRetained(scratch.ownerUrl, retained);
    await owner.connect();
    const installed = async () => (await owner.query(
      "SELECT relname FROM pg_class WHERE relnamespace='public'::regnamespace AND relname=ANY($1::text[]) ORDER BY relname",
      [tables])).rows.map(row => row.relname);
    assert.deepEqual(await installed(), []);
    await owner.query("BEGIN");
    try {
      await owner.query(migration);
      assert.deepEqual(await installed(), [...tables].sort());
    } finally {
      await owner.query("ROLLBACK");
    }
    assert.deepEqual(await installed(), []);
    assert.deepEqual(await snapshotRetained(scratch.ownerUrl, retained, before.columns), before);
  } finally {
    await owner.end();
    await scratch.drop();
  }
});
