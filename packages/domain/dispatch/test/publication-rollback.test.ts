/** Scripted connection transport failures only; no PostgreSQL outcome/role proof. */
import assert from "node:assert/strict";
import test from "node:test";
import {createSqlPublicationRepository,type PublicationSqlDependencies} from "../src/publication-sql.ts";
import {PublicationResourceConflict} from "../src/sunday-publication.ts";

function fixture(rollbackFails:boolean){
  const calls:string[]=[];const releases:unknown[]=[];let connections=0;
  const deps={readers:{},pool:{async connect(){connections++;return {
    async query(sql:string){calls.push(sql);if(sql==="ROLLBACK"&&rollbackFails)throw Error("synthetic rollback transport failure");return {rows:[]};},
    release(reason?:unknown){releases.push(reason);},
  };}}} as unknown as PublicationSqlDependencies;
  return {repo:createSqlPublicationRepository(deps),calls,releases,get connections(){return connections;}};
}

for(const failure of ["business","receipt-race"] as const)test(`unconfirmed rollback quarantines connection and prevents ${failure} mapping/retry`,async()=>{
  // what_bug_this_catches: rollback transport failure becomes a definite refusal
  // or a second attempt while the first transaction's outcome is still unknown.
  const f=fixture(true);let runs=0;let caught:unknown;
  try{await f.repo.transaction(async tx=>{
    runs++;await tx.query("STAGED_SYNTHETIC_EFFECT");
    if(failure==="business")throw new PublicationResourceConflict();
    throw Object.assign(Error("synthetic receipt race"),{code:"23505",constraint:"command_receipt_pkey"});
  });}catch(error){caught=error;}
  assert.equal(f.connections,1);assert.equal(runs,1);
  assert.ok(caught instanceof Error);assert.equal(caught.constructor.name,"PublicationTransactionUncertainError");
  assert.ok(!(caught instanceof PublicationResourceConflict));
  assert.deepEqual(f.releases,[true]);
  assert.equal(f.calls.filter(sql=>sql==="ROLLBACK").length,1);
  assert.equal(f.calls.includes("COMMIT"),false);
});

test("confirmed rollback preserves known resource conflict and ordinary release",async()=>{
  // what_bug_this_catches: an infrastructure fix erases the known-conflict positive behavior.
  const f=fixture(false);
  await assert.rejects(f.repo.transaction(async tx=>{
    await tx.query("STAGED_SYNTHETIC_EFFECT");
    throw Object.assign(Error("synthetic resource conflict"),{code:"23P01",constraint:"resource_commitment_no_overlap"});
  }),PublicationResourceConflict);
  assert.equal(f.connections,1);assert.deepEqual(f.releases,[undefined]);
  assert.equal(f.calls.filter(sql=>sql==="ROLLBACK").length,1);
});

test("confirmed rollback permits exactly one receipt-race retry to read winner",async()=>{
  // what_bug_this_catches: retry is either disabled after a known abort or allowed before one.
  const f=fixture(false);let runs=0;
  const value=await f.repo.transaction(async tx=>{
    runs++;await tx.query("STAGED_SYNTHETIC_EFFECT");
    if(runs===1)throw Object.assign(Error("synthetic receipt race"),{code:"23505",constraint:"command_receipt_pkey"});
    return "original-winner-receipt";
  });
  assert.equal(value,"original-winner-receipt");assert.equal(f.connections,2);assert.equal(runs,2);
  assert.deepEqual(f.releases,[undefined,undefined]);
  assert.equal(f.calls.filter(sql=>sql==="ROLLBACK").length,1);
  assert.equal(f.calls.filter(sql=>sql==="COMMIT").length,1);
});

function commitFixture(failure: "resource" | "receipt-race" | null) {
  let connections=0, appliedCommits=0, rollbacks=0;
  const releases:unknown[]=[];
  const repo=createSqlPublicationRepository({readers:{},pool:{async connect(){
    connections++;return {
      async query(sql:string){
        if(sql==="COMMIT"){
          // Scripted server-applied commit with a lost/error response; ROLLBACK
          // afterward succeeds but cannot undo the already committed effects.
          appliedCommits++;
          if(failure)throw Object.assign(Error("synthetic COMMIT response lost"),failure==="resource"
            ?{code:"23P01",constraint:"resource_commitment_no_overlap"}
            :{code:"23505",constraint:"command_receipt_pkey"});
        }
        if(sql==="ROLLBACK")rollbacks++;
        return {rows:[]};
      },
      release(reason?:unknown){releases.push(reason);},
    };
  }}} as unknown as PublicationSqlDependencies);
  return {repo,releases,get connections(){return connections;},get appliedCommits(){return appliedCommits;},get rollbacks(){return rollbacks;}};
}

for(const failure of ["resource","receipt-race"] as const)test(`lost COMMIT response prevents ${failure} refusal/retry despite successful cleanup`,async()=>{
  // what_bug_this_catches: successful cleanup after lost COMMIT acknowledgment
  // is incorrectly treated as proof of abort and permits refusal or duplicate work.
  const f=commitFixture(failure);let runs=0;
  await assert.rejects(f.repo.transaction(async tx=>{runs++;await tx.query("STAGED_SYNTHETIC_EFFECT");return "publication-receipt";}),
    error=>error instanceof Error&&error.constructor.name==="PublicationTransactionUncertainError");
  assert.equal(runs,1);assert.equal(f.connections,1);assert.equal(f.appliedCommits,1);
  assert.equal(f.rollbacks,1);
  assert.deepEqual(f.releases,[true]);
});

test("acknowledged COMMIT returns original receipt with ordinary release",async()=>{
  // what_bug_this_catches: uncertainty handling rejects a confirmed successful commit.
  const f=commitFixture(null);let runs=0;
  assert.equal(await f.repo.transaction(async()=>{runs++;return "publication-receipt";}),"publication-receipt");
  assert.equal(runs,1);assert.equal(f.connections,1);assert.equal(f.appliedCommits,1);
  assert.equal(f.rollbacks,0);assert.deepEqual(f.releases,[undefined]);
});
