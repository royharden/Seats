import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type { Pool } from "pg";
import type { Tx } from "@seats/db";
import { TransactionUncertainError, withTransaction } from "../../../../packages/db/src/tx.ts";
import { createPublicationWorkerRpc, PublicationWorkerRpcUnavailable } from "./publication-worker-rpc.ts";
import { PUBLICATION_V3_ALGORITHM as PUBLICATION_CURRENT_ALGORITHM, PUBLICATION_V3_DECISION as PUBLICATION_CURRENT_DECISION } from "./publication-current-decision-v3.ts";
import { observeDatabaseClockBatch,observedDatabaseClockMicros,databaseTimestampMicros } from "../../../../packages/shared/src/database-clock.ts";

test("worker RPC refuses a query accessor before invoking its getter",()=>{
 const f=fixture(),original=f.tx.query;let getters=0;
 const tx=Object.defineProperty({},"query",{get(){getters++;return original;}}) as Tx;
 assert.throws(()=>createPublicationWorkerRpc(tx),PublicationWorkerRpcUnavailable);
 assert.equal(getters,0);assert.equal(f.calls.length,0);
});

test("worker RPC refuses a proxy Tx before invoking its traps",()=>{
 const f=fixture();let traps=0;
 const tx=new Proxy(f.tx,{get(target,key,receiver){traps++;return Reflect.get(target,key,receiver);}});
 assert.throws(()=>createPublicationWorkerRpc(tx),PublicationWorkerRpcUnavailable);
 assert.equal(traps,0);assert.equal(f.calls.length,0);
});

test("worker RPC rejects callable Proxy query DATA without traps and permanently poisons the original Tx",async()=>{
 // what_bug_this_catches: a callable Proxy passes typeof function custody, runs its apply trap, and leaves shared original-Tx history reusable after restoration.
 const {currentPublishedQuery}=await import("../../../api/src/dispatch/current-published-eligibility.ts");
 assert.equal(typeof currentPublishedQuery,"function","Required current API custody helper must be installed");
 const f=fixture(),original=f.tx.query;let applyTraps=0,propertyTraps=0;
 assert.ok(observeDatabaseClockBatch(f.tx,["2026-10-17T12:00:00Z"]));
 f.tx.query=new Proxy(original,{
  apply(target,receiver,args){applyTraps++;return Reflect.apply(target,receiver,args);},
  get(target,key,receiver){propertyTraps++;return Reflect.get(target,key,receiver);},
 });
 assert.throws(()=>createPublicationWorkerRpc(f.tx),PublicationWorkerRpcUnavailable);
 assert.equal(applyTraps,0);assert.equal(propertyTraps,0);assert.equal(f.calls.length,0);
 assert.equal(observedDatabaseClockMicros(f.tx),null);
 Object.defineProperty(f.tx,"query",{configurable:true,writable:true,value:original});
 assert.equal(observeDatabaseClockBatch(f.tx,["2026-10-17T12:00:01Z"]),false,"restoring original query cannot repair shared clock history");
 assert.throws(()=>createPublicationWorkerRpc(f.tx),PublicationWorkerRpcUnavailable);
 assert.throws(()=>currentPublishedQuery(f.tx,original));
 await assert.rejects(f.rpc.claim(scope),PublicationWorkerRpcUnavailable);
 assert.equal(applyTraps,0);assert.equal(propertyTraps,0);assert.equal(f.calls.length,0,"neither restored nor previously captured query may execute after custody denial");
});

test("worker RPC accepts an ordinary own query DATA callable before capture",async()=>{
 // what_bug_this_catches: Proxy rejection must not become a universal pre-capture ordinary-function replacement prohibition.
 const f=fixture(),original=f.tx.query;let calls=0;
 f.tx.query=function<T extends Row>(this:Tx,sql:string,params?:readonly unknown[]):Promise<T[]>{
  calls++;assert.equal(this,f.tx);return Reflect.apply(original,this,[sql,params]) as Promise<T[]>;
 };
 const lease=await createPublicationWorkerRpc(f.tx).claim(scope);assert.ok(lease);
 assert.equal(calls,1);assert.equal(f.calls.length,1);assert.equal(lease.sourceOutboxId,scope.sourceOutboxId);
 assert.ok(observeDatabaseClockBatch(f.tx,[lease.databaseNow]));
});

test("unknown zero-row RPC cannot discard hidden clock history and recover on the original Tx",async()=>{
 const f=fixture();assert.ok(observeDatabaseClockBatch(f.tx,["2026-10-17T12:00:00Z"]));f.override(()=>[]);
 assert.equal(await f.rpc.resolveCurrentSource(id(2)),null);
 assert.equal(observeDatabaseClockBatch(f.tx,["2026-10-17T12:00:01Z"]),false);
 const calls=f.calls.length;f.override(undefined);
 await assert.rejects(async()=>createPublicationWorkerRpc(f.tx).claim(scope),PublicationWorkerRpcUnavailable);
 assert.equal(f.calls.length,calls,"a new factory cannot reopen the failed original Tx");
});
test("unknown original SQL exception escapes once and poisons the same Tx before further RPCs",async()=>{
 const f=fixture(),failure=new Error("synthetic SQL connection lost");let runs=0;
 f.override(()=>{runs++;throw failure;});await assert.rejects(f.rpc.claim(scope),e=>e===failure);
 assert.equal(observeDatabaseClockBatch(f.tx,["2026-10-17T12:00:01Z"]),false);
 await assert.rejects(f.rpc.claim(scope),PublicationWorkerRpcUnavailable);assert.equal(runs,1);
});
test("ambiguous RPC cardinality poisons hidden original-Tx clocks instead of permitting later recovery",async()=>{
 const f=fixture();f.override(()=>[{},{}]);await assert.rejects(f.rpc.resolveCurrentSource(id(2)),PublicationWorkerRpcUnavailable);
 assert.equal(observeDatabaseClockBatch(f.tx,["2026-10-17T12:00:01Z"]),false);
});
test("saved intrinsic invocation never reads an original query function's mutable call/apply/bind properties",async()=>{
 const f=fixture();let getters=0;
 for(const name of ["call","apply","bind"])Object.defineProperty(f.tx.query,name,{get(){getters++;throw Error("mutable invocation metadata must not execute");}});
 const rpc=createPublicationWorkerRpc(f.tx),lease=await rpc.claim(scope);assert.ok(lease);
 assert.equal(getters,0);assert.equal(f.calls.length,1);assert.equal(lease.sourceOutboxId,scope.sourceOutboxId);
});

const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const scope = { tenantId: id(1), sourceOutboxId: id(2), holderId: "worker-a" };
type Row = Record<string, unknown>;
function fixture() {
  const calls: { sql: string; params: readonly unknown[] }[] = [];
  let current: Row = {};
  let override: ((sql: string, params: readonly unknown[]) => Row[] | Promise<Row[] | undefined> | undefined) | undefined;
  const facts = { scope: { kind: "selected-recipient", personId: id(3) }, texts: [{ phone: "+12025550166" }] };
  const origin = { notice: { tenantId: id(1), sourceOutboxId: id(2) }, assignments: [] };
  function factRow(): Row {
    return { tenant_id: current.tenant_id, job_id: current.job_id, occurrence_id: current.occurrence_id,
      recipient_person_id: current.recipient_person_id, recipient_audience: current.recipient_audience,
      about_person_ids: current.about_person_ids, revision: current.revision, valid_until: current.valid_until,
      database_now: current.database_now, contact_revision: "4", consent_revision: "5", recipient_authority_revision: "6",
      local_today: "2026-10-17", timezone: "America/New_York", facts };
  }
  const tx: Tx = { async query<T extends Row>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
    calls.push({ sql, params });
    if (sql.includes("seats_claim_publication_worker_lease")) current = {
      tenant_id: params[0], job_id: params[1], lease_id: params[3], occurrence_id: id(7), purpose: "messaging.dispatch",
      holder_id: params[2], revision: "9007199254740993", permitted_person_ids: [id(3)], recipient_person_id: id(3),
      recipient_audience: "requester", about_person_ids: [id(4)], valid_until: "2026-10-17T12:02:00.000Z",
      database_now: "2026-10-17T12:00:00.000Z", change_class: null,
    };
    const selected = await override?.(sql, params);
    if (selected) return selected as T[];
    if (sql.includes("seats_read_publication_recipient_facts")) return [factRow()] as T[];
    if (sql.includes("seats_read_publication_origin")) return [{ origin }] as unknown as T[];
    return [{ ...current }] as T[];
  } };
  return { tx, rpc: createPublicationWorkerRpc(tx), calls, facts, origin, factRow,
    override(fn: typeof override) { override = fn; }, get current() { return current; } };
}

test("fixed same-Tx RPCs preserve bigint scope and keep the random lease token private", async () => {
  const f = fixture(), lease = await f.rpc.claim(scope); assert.ok(lease);
  assert.equal(lease.revision, "9007199254740993");
  assert.ok(Object.isFrozen(lease) && Object.isFrozen(lease.aboutPersonIds));
  const required = await f.rpc.require(lease); assert.ok(required);
  const claim = f.calls[0]!, require = f.calls[1]!;
  assert.match(require.params[3] as string, /^[0-9a-f]{64}$/);
  assert.equal(createHash("sha256").update(require.params[3] as string).digest("hex"), claim.params[4]);
  assert.equal(JSON.stringify(lease).includes(require.params[3] as string), false);
  assert.equal(require.params[5], "9007199254740993");
  assert.equal(await f.rpc.readOrigin(lease) !== null, true);
  const data = await f.rpc.readRecipientFacts(lease); assert.ok(data);
  assert.equal(data.contactRevision, "4"); assert.equal(data.lease.recipientPersonId, id(3));
  assert.deepEqual(data.facts, f.facts);
  assert.equal(JSON.stringify(data).includes(require.params[3] as string), false);
  assert.equal(f.calls.length, 6);
  for (const { sql } of f.calls) {
    assert.match(sql, /FROM public\.seats_(?:claim_publication_worker_lease|require_publication_worker_lease|read_publication_origin|read_publication_recipient_facts)\(/);
    assert.doesNotMatch(sql, /\b(?:BEGIN|COMMIT|ROLLBACK|INSERT|UPDATE|DELETE|SET ROLE)\b/);
  }
});

test("claim captures caller scalars before its first SQL await", async () => {
  const f = fixture(), request = { ...scope };
  f.override(async sql => { if (sql.includes("seats_claim")) { request.tenantId = id(99); request.holderId = "changed"; } return undefined; });
  const lease = await f.rpc.claim(request); assert.ok(lease);
  assert.equal(lease.tenantId, scope.tenantId); assert.equal(lease.holderId, scope.holderId);
});

test("complete safety DATA uses only genuine fixed six-argument lease scope and snapshots before final require",async()=>{
  // what_bug_this_catches: full bundle read becomes a generic SQL/recipient port
  // or a mutable post-await JSON object instead of actual protected source DATA.
  const f=fixture(),lease=await f.rpc.claim(scope);assert.ok(lease);
  const raw={schemaVersion:"source-data-not-an-allow",scope:{tenantId:scope.tenantId},rows:[{value:"original"}]};
  f.override(sql=>{if(sql.includes("seats_read_publication_current_safety"))return[{safety:raw}];if(sql.includes("seats_require_publication_worker_lease"))raw.rows[0]!.value="changed";return undefined;});
  const result=await f.rpc.readCurrentSafety(lease);assert.ok(result);
  assert.deepEqual(result.safety,{schemaVersion:"source-data-not-an-allow",scope:{tenantId:scope.tenantId},rows:[{value:"original"}]});
  assert.ok(Object.isFrozen(result)&&Object.isFrozen(result.safety));
  const call=f.calls.find(c=>c.sql.includes("seats_read_publication_current_safety"))!;
  assert.deepEqual(call.params.slice(0,3),[scope.tenantId,scope.sourceOutboxId,lease.leaseId]);
  assert.equal(call.params.length,6);assert.equal(call.params[4],scope.holderId);assert.equal(call.params[5],lease.revision);
  assert.doesNotMatch(JSON.stringify(result),new RegExp(String(call.params[3])));
});
test("forged or foreign factory handles cannot read the complete raw bundle",async()=>{
  const f=fixture(),other=fixture(),lease=await f.rpc.claim(scope);assert.ok(lease);
  await assert.rejects(f.rpc.readCurrentSafety({...lease}),PublicationWorkerRpcUnavailable);
  await assert.rejects(other.rpc.readCurrentSafety(lease),PublicationWorkerRpcUnavailable);
  assert.equal(f.calls.length,1);assert.equal(other.calls.length,0);
});
for(const rows of[[],[{safety:{}}],[{safety:null}],[{safety:{},extra:"private"}],[{safety:{}},{safety:{}}]])test(`raw safety transport keeps zero/invalid rows explicit ${JSON.stringify(rows)}`,async()=>{
  const f=fixture(),lease=await f.rpc.claim(scope);assert.ok(lease);f.override(sql=>sql.includes("seats_read_publication_current_safety")?rows:undefined);
  if(rows.length===0)assert.equal(await f.rpc.readCurrentSafety(lease),null);
  else if(rows.length===1&&rows[0]!.safety!==null&&Object.keys(rows[0]!).length===1)assert.ok(await f.rpc.readCurrentSafety(lease)); // DATA only, never an allow.
  else await assert.rejects(f.rpc.readCurrentSafety(lease),PublicationWorkerRpcUnavailable);
});
test("expired current lease after raw safety read stays unavailable",async()=>{
  const f=fixture(),lease=await f.rpc.claim(scope);assert.ok(lease);f.override(sql=>sql.includes("seats_read_publication_current_safety")?[{safety:{}}]:sql.includes("seats_require_publication_worker_lease")?[]:undefined);
  assert.equal(await f.rpc.readCurrentSafety(lease),null);
});

test("zero-row claim and DATA are unavailable, rather than success or a fallback", async () => {
  const f = fixture(); f.override(() => []); assert.equal(await f.rpc.claim(scope), null);
  f.override(undefined);await assert.rejects(f.rpc.claim(scope),PublicationWorkerRpcUnavailable);
  assert.equal(f.calls.length,1,"zero-row highwater is unknown; no same-Tx recovery");
  for(const method of ["require","readOrigin","readRecipientFacts"] as const){
    const fresh=fixture(),lease=await fresh.rpc.claim(scope);assert.ok(lease);fresh.override(()=>[]);
    assert.equal(await fresh.rpc[method](lease),null);
  }
});

test("a forged lease or a lease from a different transaction cannot issue an RPC", async () => {
  const f = fixture(), other = fixture(), lease = await f.rpc.claim(scope); assert.ok(lease);
  await assert.rejects(other.rpc.require(lease), PublicationWorkerRpcUnavailable);
  await assert.rejects(f.rpc.require({ ...lease }), PublicationWorkerRpcUnavailable);
  assert.equal(other.calls.length, 0); assert.equal(f.calls.length, 1);
});

for (const [label, value] of [
  ["tenant_id", id(99)], ["job_id", id(99)], ["lease_id", id(99)], ["holder_id", "another"],
  ["purpose", "messaging.ingress"], ["revision", 1], ["revision", "01"], ["revision", "9223372036854775808"],
  ["recipient_audience", "admin"], ["recipient_person_id", id(99)], ["permitted_person_ids", [id(3), id(4)]],
  ["about_person_ids", [id(4), id(4)]], ["change_class", "urgent"], ["valid_until", "2026-10-17T12:00:00.000Z"],
  ["database_now", "invalid"],
] as const) {
  test(`malformed or mismatched claim ${label}=${JSON.stringify(value)} is denied`, async () => {
    const f = fixture();
    f.override(() => [{ ...f.current, [label]: value }]);
    await assert.rejects(f.rpc.claim(scope), PublicationWorkerRpcUnavailable);
    assert.equal(f.calls.length, 1);
  });
}

test("duplicate or extra-column RPC rows fail closed", async () => {
  const f = fixture(); f.override(() => [f.current, f.current]);
  await assert.rejects(f.rpc.claim(scope), PublicationWorkerRpcUnavailable);
  f.override(() => [{ ...f.current, unexpected: "+12025550166" }]);
  await assert.rejects(f.rpc.claim(scope), error => error instanceof PublicationWorkerRpcUnavailable && !error.message.includes("12025550166"));
});

for (const [label, value] of [["revision", "2"], ["occurrence_id", id(99)], ["about_person_ids", [id(99)]],
  ["change_class", "changed_pickup"], ["database_now", "2026-10-17T11:59:59.000Z"],
  ["valid_until", "2026-10-17T12:03:00.000Z"]] as const) {
  test(`require rejects changed lease identity ${label}`, async () => {
    const f = fixture(), lease = await f.rpc.claim(scope); assert.ok(lease);
    f.override(() => [{ ...f.current, [label]: value }]);
    await assert.rejects(f.rpc.require(lease), PublicationWorkerRpcUnavailable);
  });
}

test("DATA reads recheck the persisted lease after data retrieval and hold on revocation", async () => {
  for(const method of ["readOrigin","readRecipientFacts"] as const){
    const f=fixture(),lease=await f.rpc.claim(scope);assert.ok(lease);
    f.override(sql=>sql.includes("seats_require")?[]:undefined);
    assert.equal(await f.rpc[method](lease),null);assert.match(f.calls[2]!.sql,/seats_require/);
    const count=f.calls.length;await assert.rejects(f.rpc[method](lease),PublicationWorkerRpcUnavailable);
    assert.equal(f.calls.length,count,"a revoked/unknown clock cannot open another protected query");
  }
});

test("origin and private facts are immutable snapshots across the final SQL await", async () => {
  const f = fixture(), lease = await f.rpc.claim(scope); assert.ok(lease);
  f.override(sql => { if (sql.includes("seats_require")) f.origin.notice.tenantId = id(99); return undefined; });
  assert.deepEqual(await f.rpc.readOrigin(lease), { notice: { tenantId: id(1), sourceOutboxId: id(2) }, assignments: [] });
  f.override(sql => { if (sql.includes("seats_require")) f.facts.texts[0]!.phone = "changed"; return undefined; });
  const data = await f.rpc.readRecipientFacts(lease); assert.ok(data);
  assert.deepEqual(data.facts, { scope: { kind: "selected-recipient", personId: id(3) }, texts: [{ phone: "+12025550166" }] });
  assert.ok(Object.isFrozen(data.facts));
});

for (const [label, value] of [["tenant_id", id(99)], ["recipient_person_id", id(99)], ["revision", "2"],
  ["about_person_ids", [id(99)]], ["local_today", "2026-02-31"], ["contact_revision", "NaN"],
  ["valid_until", "2026-10-17T12:03:00.000Z"], ["database_now", "2026-10-17T12:02:00.000Z"], ["facts", null]] as const) {
  test(`recipient frame rejects mismatched or malformed ${label}`, async () => {
    const f = fixture(), lease = await f.rpc.claim(scope); assert.ok(lease);
    f.override(sql => sql.includes("seats_read_publication_recipient_facts") ? [{ ...f.factRow(), [label]: value }] : undefined);
    await assert.rejects(f.rpc.readRecipientFacts(lease), PublicationWorkerRpcUnavailable);
    assert.equal(f.calls.length, 2); // No fallback or authority success after malformed DATA.
  });
}

test("database failures and uncertain transaction errors escape unchanged without retry", async () => {
  const f = fixture(), lease = await f.rpc.claim(scope); assert.ok(lease);
  const failure = new TransactionUncertainError("commit"); f.override(() => { throw failure; });
  await assert.rejects(f.rpc.readOrigin(lease), error => error === failure);
  assert.equal(f.calls.length, 2);
});

test("outer unconfirmed COMMIT is never converted to successful lease consumption", async () => {
  const f = fixture(), commands: string[] = [], releases: unknown[] = [];
  const pool = { async connect() { return {
    async query(sql: string, params?: readonly unknown[]) {
      commands.push(sql);
      if (sql === "COMMIT") throw new Error("commit reply lost");
      if (sql === "BEGIN" || sql === "ROLLBACK") return { rows: [] };
      return { rows: await f.tx.query(sql, params) };
    }, release(discard?: boolean) { releases.push(discard); },
  }; } } as unknown as Pool;
  await assert.rejects(withTransaction(pool, async tx => createPublicationWorkerRpc(tx).claim(scope)),
    error => error instanceof TransactionUncertainError && error.phase === "commit");
  assert.equal(commands.filter(x => x === "BEGIN").length, 1);
  assert.equal(commands.filter(x => x === "COMMIT").length, 1);
  assert.equal(commands.filter(x => x === "ROLLBACK").length, 1);
  assert.deepEqual(releases, [true]);
});

test("invalid scope is refused before SQL", async () => {
  const f = fixture();
  await assert.rejects(f.rpc.claim({ ...scope, tenantId: "not-a-uuid" }), PublicationWorkerRpcUnavailable);
  await assert.rejects(f.rpc.claim({ ...scope, holderId: "  " }), PublicationWorkerRpcUnavailable);
  assert.equal(f.calls.length, 0);
});

for (const finalClock of ["2026-10-17T12:00:30.000Z", "2026-10-17T12:01:00.000Z", "2026-10-17T12:01:01.000Z"]) {
  test(`facts observation is bracketed by final actual database clock ${finalClock}`, async () => {
    const f = fixture(), lease = await f.rpc.claim(scope); assert.ok(lease);
    f.override(sql => {
      if (sql.includes("seats_read_publication_recipient_facts")) return [{ ...f.factRow(), database_now: "2026-10-17T12:01:00.000Z" }];
      if (sql.includes("seats_require")) return [{ ...f.current, database_now: finalClock }];
      return undefined;
    });
    if (finalClock < "2026-10-17T12:01:00.000Z") {
      await assert.rejects(f.rpc.readRecipientFacts(lease), PublicationWorkerRpcUnavailable);
    } else {
      const data = await f.rpc.readRecipientFacts(lease); assert.ok(data);
      assert.equal(data.lease.databaseNow, finalClock);
    }
    assert.equal(f.calls.length, 3);
  });
}

for (const [finalClock, rejected] of [["2026-10-17 12:01:00.000100+00", true],
  ["2026-10-17T08:01:00.000900-04:00", false], ["2026-10-17 12:01:00.000901+00", false]] as const) {
  test(`actual PostgreSQL microseconds and timezone offsets fence final clock ${finalClock}`, async () => {
    const f = fixture(), lease = await f.rpc.claim(scope); assert.ok(lease);
    f.override(sql => {
      if (sql.includes("seats_read_publication_recipient_facts")) return [{ ...f.factRow(), database_now: "2026-10-17 12:01:00.000900+00" }];
      if (sql.includes("seats_require")) return [{ ...f.current, database_now: finalClock }];
      return undefined;
    });
    if (rejected) await assert.rejects(f.rpc.readRecipientFacts(lease), PublicationWorkerRpcUnavailable);
    else { const data = await f.rpc.readRecipientFacts(lease); assert.ok(data); assert.equal(data.lease.databaseNow, finalClock); }
  });
}

test("original Tx query capability is captured before caller method replacement", async () => {
  const f = fixture(); let replaced = 0;
  f.tx.query = async () => { replaced++; throw new Error("replacement must not receive queries"); };
  assert.ok(await f.rpc.claim(scope)); assert.equal(replaced, 0); assert.equal(f.calls.length, 1);
});
for (const method of ["origin", "facts"] as const) {
  test(`private token cannot be rerouted by Tx query replacement during ${method} await`, async () => {
    const f = fixture(), lease = await f.rpc.claim(scope); assert.ok(lease);
    let diverted = 0, tokenIntercepted = false;
    f.override(sql => {
      if (sql.includes(method === "origin" ? "seats_read_publication_origin" : "seats_read_publication_recipient_facts")) {
        f.tx.query = async <T extends Row>(_sql: string, params: readonly unknown[] = []): Promise<T[]> => {
          diverted++; tokenIntercepted ||= typeof params[3] === "string" && /^[0-9a-f]{64}$/.test(params[3]); return [];
        };
      }
      return undefined;
    });
    const result = method === "origin" ? await f.rpc.readOrigin(lease) : await f.rpc.readRecipientFacts(lease);
    assert.ok(result); assert.equal(diverted, 0); assert.equal(tokenIntercepted, false);
    assert.equal(f.calls.length, 3);
  });
}

function currentContext(f:ReturnType<typeof fixture>,patch:Row={}):Row{
  return {target_id:id(60),key_id:id(50),key_version:"v1",database_oid:"16384",server_started_micros:"1760000000000000",
    backend_pid:"1234",transaction_id:"42",lease_token_binding:f.calls[0]!.params[4],algorithm_version:PUBLICATION_CURRENT_ALGORITHM,
    decision:PUBLICATION_CURRENT_DECISION,expires_micros:"1792238520000000",database_now_micros:"1792238400000000",...patch};
}
const currentFinal={attemptId:id(20),originFingerprint:"a".repeat(64),recipientFingerprint:"b".repeat(64),proof:"c".repeat(64),
  noticePurpose:"assignment" as const,currentSafetyFingerprint:"d".repeat(64),expiresMicros:"1792238519999999",priorObservedMicros:"1792238400000000"};

test("v3 physical context binds the real opaque token and rejects old recipient-only protocol",async()=>{
  // what_bug_this_catches: an SMS-only v1 statement or another lease's token
  // silently masquerades as full current route/contact acceptance.
  const f=fixture(),lease=await f.rpc.claim(scope);assert.ok(lease);
  f.override(sql=>sql.includes("seats_publication_decision_context")?[currentContext(f)]:undefined);
  const result=await f.rpc.currentDecisionContext(lease,id(20));assert.ok(result);
  assert.equal(result.algorithmVersion,PUBLICATION_CURRENT_ALGORITHM);assert.equal(result.decision,PUBLICATION_CURRENT_DECISION);
  assert.equal(f.calls.at(-1)!.params.length,7);assert.equal(f.calls.at(-1)!.params[6],id(20));
  await assert.rejects(f.rpc.decisionContext(lease,id(20)),PublicationWorkerRpcUnavailable);
  assert.equal(JSON.stringify(result).includes(String(f.calls.at(-1)!.params[3])),false);
});
for(const patch of [
  {algorithm_version:"facts004-notice-planner-v1"},{decision:"selected-recipient/receiving/all-about/v1"},
  {algorithm_version:"canonical-route-contact-sms-v2"},{decision:"current-source/route-contact/sms-receiving/v2"},
  {lease_token_binding:"f".repeat(64)},{key_version:"v2"},{database_oid:16384},{transaction_id:"042"},
  {expires_micros:"1792238400000000"},{expires_micros:"1792238520000001"},{database_now_micros:"1792238399999999"},
  {unexpected:true},
])test(`v3 context rejects wrong protocol/physical identity/expiry ${JSON.stringify(patch)}`,async()=>{
  const f=fixture(),lease=await f.rpc.claim(scope);assert.ok(lease);
  f.override(sql=>sql.includes("seats_publication_decision_context")?[currentContext(f,patch)]:undefined);
  await assert.rejects(f.rpc.currentDecisionContext(lease,id(20)),PublicationWorkerRpcUnavailable);
});

test("v3 final transports exactly fixed14args and preserves a one-microsecond earlier expiry",async()=>{
  const f=fixture(),lease=await f.rpc.claim(scope);assert.ok(lease);
  f.override(sql=>sql.includes("seats_finalize_publication_enqueue")?[{intent_id:id(40),created:true,intent_state:"pending",outcome:"enqueued"}]:undefined);
  assert.deepEqual(await f.rpc.finalizeCurrent(lease,currentFinal),{intentId:id(40),created:true,intentState:"pending",outcome:"enqueued"});
  const call=f.calls.at(-1)!;assert.equal(call.params.length,14);
  assert.deepEqual(call.params.slice(6),[id(20),currentFinal.originFingerprint,currentFinal.recipientFingerprint,currentFinal.proof,
    "assignment",currentFinal.currentSafetyFingerprint,"1792238519999999","1792238400000000"]);
  assert.match(call.sql,/\$14::text/);assert.doesNotMatch(call.sql,/\b(?:BEGIN|COMMIT|INSERT|UPDATE|SET ROLE)\b/);
});
for(const patch of [
  {noticePurpose:"cancellation"},{currentSafetyFingerprint:"bad"},{proof:"c".repeat(63)},
  {expiresMicros:"1792238520000001"},{expiresMicros:"1792238400000000"},{expiresMicros:"01792238519999999"},
  {expiresMicros:1792238519999999},{priorObservedMicros:undefined},{priorObservedMicros:""},{priorObservedMicros:"1792238399999999"},
  {priorObservedMicros:"1792238519999999"},{priorObservedMicros:"01792238400000000"},{priorObservedMicros:1792238400000000},{priorObservedMicros:"1792238400000001"},
])test(`v3 final rejects unsafe input before SQL ${JSON.stringify(patch)}`,async()=>{
  const f=fixture(),lease=await f.rpc.claim(scope);assert.ok(lease);const before=f.calls.length;
  await assert.rejects(f.rpc.finalizeCurrent(lease,{...currentFinal,...patch} as unknown as Parameters<typeof f.rpc.finalizeCurrent>[1]),PublicationWorkerRpcUnavailable);
  assert.equal(f.calls.length,before);
});

test("copied/foreign opaque leases cannot request a v3 context or final",async()=>{
  const f=fixture(),other=fixture(),lease=await f.rpc.claim(scope);assert.ok(lease);
  await assert.rejects(f.rpc.currentDecisionContext({...lease},id(20)),PublicationWorkerRpcUnavailable);
  await assert.rejects(other.rpc.currentDecisionContext(lease,id(20)),PublicationWorkerRpcUnavailable);
  await assert.rejects(f.rpc.finalizeCurrent({...lease},currentFinal),PublicationWorkerRpcUnavailable);
  await assert.rejects(other.rpc.finalizeCurrent(lease,currentFinal),PublicationWorkerRpcUnavailable);
  assert.equal(f.calls.length,1);assert.equal(other.calls.length,0);
});

test("v3 final empty result is unavailable; original SQL failure escapes without retry",async()=>{
  const f=fixture(),lease=await f.rpc.claim(scope);assert.ok(lease);
  f.override(sql=>sql.includes("seats_finalize_publication_enqueue")?[]:undefined);
  assert.equal(await f.rpc.finalizeCurrent(lease,currentFinal),null);
  const failure=new TransactionUncertainError("commit");let finals=0;
  const fresh=fixture(),freshLease=await fresh.rpc.claim(scope);assert.ok(freshLease);
  fresh.override(sql=>{if(sql.includes("seats_finalize_publication_enqueue")){finals++;throw failure;}return undefined;});
  await assert.rejects(fresh.rpc.finalizeCurrent(freshLease,currentFinal),e=>e===failure);assert.equal(finals,1);
});

test("current source locator derives only actual closed IDs and clock before catalog or attempt selection",async()=>{
  const f=fixture(),row={tenant_id:id(1),source_outbox_id:id(2),occurrence_id:id(7),database_now:"2026-10-17T12:00:00.000001Z"};
  f.override(sql=>sql.includes("seats_resolve_current_publication_locator")?[row]:undefined);
  const value=await f.rpc.resolveCurrentSource(id(2));
  assert.deepEqual(value,{tenantId:id(1),sourceOutboxId:id(2),occurrenceId:id(7),databaseNow:row.database_now});
  assert.ok(Object.isFrozen(value));assert.deepEqual(f.calls[0]!.params,[id(2)]);
  assert.doesNotMatch(JSON.stringify(value),/recipient|phone|lease|token|proof|allowed/);
  assert.equal(f.calls.length,1);
});
test("missing or foreign current locator cannot prepare or choose a caller supplied catalog",async()=>{
  const f=fixture();f.override(()=>[]);assert.equal(await f.rpc.resolveCurrentSource(id(2)),null);
  const before=f.calls.length;await assert.rejects(f.rpc.resolveCurrentSource("not-a-source"),PublicationWorkerRpcUnavailable);assert.equal(f.calls.length,before);
  f.override(()=>[{tenant_id:id(1),source_outbox_id:id(99),occurrence_id:id(7),database_now:"2026-10-17T12:00:00.000001Z"}]);
  await assert.rejects(f.rpc.resolveCurrentSource(id(2)),PublicationWorkerRpcUnavailable);
  assert.ok(f.calls.every(c=>!c.sql.includes("seats_prepare")));
});

test("canonical DATA retains its exact earlier source clock after a genuine later final lease check",async()=>{
  // what_bug_this_catches: observing every actual RPC sample must not reinterpret
  // a later canonical consumption of earlier DATA as a new backward SQL sample.
  // Moving the DATA timestamp forward would weaken future-source-field checks.
  const f=fixture(),lease=await f.rpc.claim(scope);assert.ok(lease);
  const sourceClock="2026-10-17T12:00:00.000100Z",finalClock="2026-10-17T12:00:00.000101Z";
  f.override(sql=>sql.includes("seats_read_publication_recipient_facts")?[{...f.factRow(),database_now:sourceClock,facts:{sourceTimestamp:sourceClock}}]
    :sql.includes("seats_require_publication_worker_lease")?[{...f.current,database_now:finalClock}]:undefined);
  const facts=await f.rpc.readRecipientFacts(lease);assert.ok(facts);
  assert.equal(facts.lease.databaseNow,finalClock);
  assert.deepEqual(facts.facts,{sourceTimestamp:sourceClock},"historical DATA remains exact and is never resubmitted as a fresh SQL sample");
  assert.equal(observedDatabaseClockMicros(f.tx),databaseTimestampMicros(finalClock),"the later actual lease query remains the shared floor");
  assert.equal(observeDatabaseClockBatch(f.tx,[sourceClock]),false,"misclassifying old DATA as fresh SQL must still poison the original Tx");
});

test("an actual RPC clock regression stays poisoned after a later recovered database sample",async()=>{
  // what_bug_this_catches: a later recovered SQL clock must not hide an earlier
  // backward actual sample merely because both follow the original lease.
  const f=fixture(),lease=await f.rpc.claim(scope);assert.ok(lease);
  let clock="2026-10-17T12:00:00.000101Z";
  f.override(sql=>sql.includes("seats_require_publication_worker_lease")?[{...f.current,database_now:clock}]:undefined);
  assert.ok(await f.rpc.require(lease));clock="2026-10-17T12:00:00.000100Z";
  await assert.rejects(f.rpc.require(lease),PublicationWorkerRpcUnavailable);
  clock="2026-10-17T12:00:00.000102Z";
  await assert.rejects(f.rpc.require(lease),PublicationWorkerRpcUnavailable);
  assert.equal(observeDatabaseClockBatch(f.tx,[clock]),false);
});

test("API-only custody poison prevents a newly constructed RPC from reading restored original Tx",async()=>{
 // what_bug_this_catches: constructor checks property identity but ignores failed shared history set by another canonical reader.
 const {currentPublishedQuery}=await import("../../../api/src/dispatch/current-published-eligibility.ts");
 assert.equal(typeof currentPublishedQuery,"function","Required current API custody helper must be installed; a TypeError is not a successful poison denial");
 const f=fixture(),original=f.tx.query;let getters=0;
 Object.defineProperty(f.tx,"query",{configurable:true,get(){getters++;return original;}});
 assert.throws(()=>currentPublishedQuery(f.tx,original));assert.equal(getters,0);
 Object.defineProperty(f.tx,"query",{configurable:true,writable:true,value:original});
 const before=f.calls.length;
 assert.throws(()=>currentPublishedQuery(f.tx,original));
 assert.throws(()=>createPublicationWorkerRpc(f.tx),PublicationWorkerRpcUnavailable);
 assert.equal(f.calls.length,before);
});
