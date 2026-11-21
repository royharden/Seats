// Run with two distinct, idle, already qualified physical backends on the
// admitted disposable target. The caller retains both connections until cleanup.
// displayInput selects a persisted revision-one fixture assignment for this rider.
import assert from "node:assert/strict";
import {setTimeout as delay} from "node:timers/promises";
import {createInitialPublicationDisplay} from "../../../../apps/api/src/dispatch/publication-display.ts";
import type {PublicationTx} from "../src/publication-sql.ts";

const display = createInitialPublicationDisplay("https://fixture.invalid");
type DisplayInput = Parameters<typeof display>[1];

export async function checkFixtureGraphLockOrders(pub: PublicationTx, writer: PublicationTx,
  input: DisplayInput, writerActor: string, session: string, user: string) {
  const {tenantId,actorId} = input.plan;
  const [rider] = input.aboutPersonIds;
  assert.equal(input.aboutPersonIds.length,1);
  const identify = async (tx: PublicationTx) => (await tx.query<{pid:number}>("SELECT pg_backend_pid() AS pid"))[0]!.pid;
  const [pubPid,writerPid] = await Promise.all([identify(pub),identify(writer)]);
  assert.notEqual(pubPid,writerPid);

  const begin = async (tx: PublicationTx, actor: string) => {
    await tx.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    await tx.query("SET LOCAL statement_timeout='10s'");
    await tx.query("SELECT set_config('seats.tenant_id',$1,true),set_config('seats.actor_id',$2,true)",[tenantId,actor]);
  };
  const authority = async () => {
    const rows = await pub.query("SELECT seats_lock_current_authority($1::uuid,$2::uuid) AS locked",[session,user]);
    assert.deepEqual(rows,[{locked:true}]);
  };
  const shared = () => pub.query("SELECT pg_advisory_xact_lock_shared(hashtextextended('seats:fixture-graph:' || $1::uuid::text,0))",[tenantId]);
  const update = () => writer.query("UPDATE public.people_profile SET birth_date=birth_date WHERE tenant_id=$1::uuid AND person_id=$2::uuid RETURNING person_id::text AS id",[tenantId,rider]);
  const displayRead = async () => assert.ok(await display(pub,input),"expected current assignment and locked profile rows");
  async function rollbackBoth() {
    try {await writer.query("ROLLBACK");} finally {await pub.query("ROLLBACK");}
  }

  // Exercise the ordinary authority-first path, and isolate the ward guard too.
  for (const withAuthority of [true,false]) {
    try {
      await begin(pub,actorId);
      await begin(writer,writerActor);
      if (withAuthority) await authority();
      await shared();
      await assert.rejects(update,{code:"55P03",message:withAuthority?"fixture authority busy":"fixture graph busy"});
      await writer.query("ROLLBACK");
      await displayRead();
    } finally {await rollbackBoth();}
  }

  // The writer gets the tuple only after the statement trigger holds both
  // transaction locks. Observe the actual backend wait before releasing it.
  let waiting: Promise<void> | undefined;
  try {
    await begin(writer,writerActor);
    await begin(pub,actorId);
    assert.deepEqual(await update(),[{id:rider}]);
    waiting = authority();
    void waiting.catch(()=>{});
    const limit=Date.now()+5000;
    let blocked=false;
    while (!blocked && Date.now()<limit) {
      const rows=await writer.query("SELECT pg_backend_pid()=ANY(pg_blocking_pids($1::integer)) AS blocked",[pubPid]);
      blocked=rows[0]?.blocked===true;
      if (!blocked) await delay(25);
    }
    assert.ok(blocked,"publication never waited on the profile writer");
    await writer.query("ROLLBACK");
    await waiting;
    await shared();
    await displayRead();
  } finally {
    try {await writer.query("ROLLBACK");}
    finally {
      try {await waiting;} finally {await pub.query("ROLLBACK");}
    }
  }
}
