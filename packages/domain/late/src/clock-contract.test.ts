import assert from "node:assert/strict";
import { test } from "node:test";
import { acceptInsertion } from "./acceptance.ts";
import { postgresAcceptanceStore } from "./postgres.ts";
import { scriptedDb, ids, scope, source, input } from "./postgres.fixture.ts";
for (const kind of ["sunday", "one_off"] as const) test(`D31 clock contract ${kind}: source start, four arguments and shared locks`, async () => {
 const f=scriptedDb();f.state.occurrenceKind=kind;f.state.clockKind=kind;
 if(kind==="one_off")f.state.canonicalWindow=false;
 assert.equal((await acceptInsertion(postgresAcceptanceStore(f.pool,scope,f.validator,f.publication,f.ingress),source,input)).code,"committed");
 const query=f.calls.find(c=>c.sql.includes("late:occurrence-clock"))!;
 assert.deepEqual(query.args,[ids.tenant,ids.occurrence,4,f.state.startsAt]);
 assert.ok(query.sql.includes("seats_late_occurrence_clock($1::uuid,$2::uuid,$3::integer,$4::timestamptz)"));
 const canonical=f.calls.findIndex(c=>c.sql.includes("late:canonical-clock"));
 const resource=f.calls.findIndex(c=>c.args.includes(`seats:resource:vehicle:${ids.vehicle}`));
 const inputLock=f.calls.findIndex(c=>c.sql.includes("seats:occ-input:"));
 assert.ok(inputLock>=0 && inputLock<resource && resource<canonical);
 assert.equal(f.calls.some(c=>c.sql.includes("JOIN seats_late_occurrence_clock c")),false);
});
const failures=["missing-source","invalid-source-start","missing-function-row","stale-revision","stale-input","wrong-kind","different-start","unknown-zone","unknown-now","missing-window","not-open","reversed-window"] as const;
for(const failure of failures)test(`D31 clock contract fails closed: ${failure}`,async()=>{
 const f=scriptedDb();
 switch(failure){
 case "missing-source":f.state.canonicalClockPresent=false;break;
 case "invalid-source-start":f.state.startsAt="unverified";break;
 case "missing-function-row":f.state.clockPresent=false;break;
 case "stale-revision":f.state.clockRevision=3;break;
 case "stale-input":f.state.clockInput=6;break;
 case "wrong-kind":f.state.clockKind="sunday";break;
 case "different-start":f.state.clockStartsAt="2026-10-15T19:00:00Z";break;
 case "unknown-zone":f.state.clockZone="";break;
 case "unknown-now":f.state.clockNow="unverified";break;
 case "missing-window":f.state.opensAt=null;break;
 case "not-open":f.state.opensAt="2026-10-15T17:14:59.001Z";break;
 case "reversed-window":f.state.opensAt="2026-10-15T18:00:00Z";break;
 }
 assert.equal((await acceptInsertion(postgresAcceptanceStore(f.pool,scope,f.validator,f.publication,f.ingress),source,input)).code,"forbidden");
 assert.equal(f.state.publications,0);assert.equal(f.data().wins,0);assert.deepEqual(f.data().outboxes,[]);
 assert.equal(Object.keys(f.data().receipts).length,0);
});
