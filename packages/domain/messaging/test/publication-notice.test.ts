// Actual input adapter/enqueue code, SQL recorder only; not actual outbox/PG delivery evidence.
import assert from "node:assert/strict";
import test from "node:test";
import type { Tx } from "@seats/db";
import { enqueuePublicationNotice, type PublicationNoticeInput, type PublicationOriginSource } from "../src/publication-notice.ts";

const authorized = { tenantId: "tenant-a", actorId: "publisher-a", capabilities: ["messaging_worker"] };
const clock = { now: () => new Date("2026-10-10T22:00:00Z") };
const notice: PublicationNoticeInput = {
  sourceOutboxId: "publication-outbox-a",
  tenantId: authorized.tenantId, occurrenceId: "sunday-a", occurrenceRevision: "3", planRevision: "8",
  recipientPersonId: "rider-a", contactRevision: "2", template: "rider-assignment.v1", templateVersion: "1",
  params: { driverFirstName:"Sam",vehicle:"Blue van",readyWindow:"09:10–09:20",leg:"outbound" }, logicalKey: "publication:sunday-a:8:rider-a:assignment:1",
  purpose: "assignment", expiresAt: null, locale: "en", consentRevision: "4", recipientAuthorityRevision: "5",
};
// Explicit canonical-origin DOUBLE. The strict production mount requires actual same-Tx SQL.
const origins=(value:PublicationNoticeInput=notice):PublicationOriginSource=>({async lockCurrent(tx,auth,id){
  assert.equal(auth.tenantId,authorized.tenantId);assert.equal(id,value.sourceOutboxId);assert.ok(tx);
  return {...value,planId:"plan-a",assignmentIds:["assignment-a","assignment-b"],disclosure:{recipientAudience:"requester" as const,aboutPersonIds:["rider-a"],subjectFirstNames:["Lee"],driverFirstNames:["Sam"]}};
}});
function recorder() {
  const records: unknown[][] = [];
  const keys = new Map<string, string>();
  const tx: Tx = { async query<T extends Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
    let rows: Record<string, unknown>[] = [];
    if (sql.includes("INSERT INTO message_intent")) {
      records.push([...params]); const key = String(params[2]);
      if (!keys.has(key)) { keys.set(key, String(params[1])); rows = [{ intent_id: params[1] }]; }
    } else if (sql.includes("SELECT intent_id::text FROM message_intent")) rows = [{ intent_id: keys.get(String(params[1])) }];
    else throw new Error("unexpected SQL in notice fixture");
    return rows as T[];
  } };
  return { tx, records, keys };
}

test("publication tuple preserves five revision pins, locale/template and a stable retry key", async () => {
  // what_bug_this_catches: consuming publication while dropping consent/authority/contact revisions.
  const f = recorder(); const first = await enqueuePublicationNotice(f.tx, authorized, notice, clock,origins());
  const retry = await enqueuePublicationNotice(f.tx, authorized, notice, clock,origins());
  assert.equal(first.created, true); assert.equal(retry.created, false); assert.equal(retry.intentId, first.intentId);
  const row = f.records[0]!;
  assert.equal(row[5], "first_assignment"); assert.equal(row[11], null);
  assert.deepEqual(JSON.parse(String(row[14])), { occurrence: 3, plan: 8, contact: 2, consent: 4, recipientAuthority: 5 });
  assert.equal(row[15], 1); assert.equal(row[16], "en"); assert.equal(f.keys.size, 1);
  assert.equal(row[17],notice.sourceOutboxId);assert.equal(row[18],"plan-a");assert.equal(row[19],null);
});

test("outbound and return have distinct supersession groups; missing display never enqueues",async()=>{
 const f=recorder();
 for(const leg of ["outbound","return"]) {
   const value={...notice,template:"rider-assignment.v1",logicalKey:`assignment:${leg}`,params:{
     driverFirstName:"Sam",vehicle:"Blue van",readyWindow:leg==="outbound"?"09:10–09:20":"14:10–14:20",leg}};
   await enqueuePublicationNotice(f.tx,authorized,value,clock,origins(value));
 }
 assert.notEqual(f.records[0]![3],f.records[1]![3]);
 assert.match(String(f.records[0]![3]),/:outbound$/);assert.match(String(f.records[1]![3]),/:return$/);
 const bad={...notice,template:"rider-assignment.v1",params:{leg:"outbound"}};
 await assert.rejects(()=>enqueuePublicationNotice(f.tx,authorized,bad,clock,origins(bad)),/display unavailable/);
 assert.equal(f.records.length,2);
});

test("unknown revision, foreign tenant, invalid expiry and first-assignment expiry reject before SQL", async () => {
  // what_bug_this_catches: coercing a malformed boundary or turning assignment expiry into a policy.
  for (const changed of [
    { ...notice, occurrenceRevision: "03" }, { ...notice, planRevision: "9007199254740993" },
    { ...notice, consentRevision: "unknown" }, { ...notice, recipientAuthorityRevision: "-1" },
    { ...notice, tenantId: "other" }, { ...notice, expiresAt: "yesterday" },
    { ...notice, expiresAt: "2026-10-11T15:00:00Z" },
  ]) {
    const f = recorder(); await assert.rejects(() => enqueuePublicationNotice(f.tx, authorized, changed, clock,origins()));
    assert.equal(f.records.length, 0);
  }
});

test("changed assignment requires explicit quiet class rather than inferring urgency", async () => {
  // what_bug_this_catches: any plan change bypassing quiet hours without a changed pickup time.
  const changed = { ...notice, purpose: "changed_assignment" as const, expiresAt: "2026-10-11T15:00:00Z" };
  const f = recorder(); await assert.rejects(() => enqueuePublicationNotice(f.tx, authorized, changed, clock,origins(changed)), /quiet-hours class/);
  await enqueuePublicationNotice(f.tx, authorized, changed, clock,origins(changed), "other_plan_change");
  assert.equal(f.records[0]![5], "other_plan_change");
});

test("readiness publication requires causing outbox and canonical same-Tx adapter before any enqueue",async()=>{
  // what_bug_this_catches: a NULL outbox lineage silently bypasses late_notice_hold.
  for(const missing of [undefined,"","   "]) {
    const f=recorder();await assert.rejects(()=>enqueuePublicationNotice(f.tx,authorized,
      {...notice,sourceOutboxId:missing} as PublicationNoticeInput,clock,origins()),/causing outbox/);
    assert.equal(f.records.length,0);
  }
  const f=recorder();await assert.rejects(()=>enqueuePublicationNotice(f.tx,authorized,notice,clock,undefined as unknown as PublicationOriginSource),/adapter required/);
  assert.equal(f.records.length,0);
});
test("missing/foreign/mismatched canonical publication lineage denies before enqueue",async()=>{
  // what_bug_this_catches: trusting a body-supplied recipient/scope instead of actual causing rows.
  const canonical={...notice,planId:"plan-a",assignmentIds:["assignment-a","assignment-b"],disclosure:{recipientAudience:"requester" as const,aboutPersonIds:["rider-a"],subjectFirstNames:["Lee"],driverFirstNames:["Sam"]}};
  for(const changed of [null,{...canonical,sourceOutboxId:"other-outbox"},{...canonical,tenantId:"other-tenant"},
    {...canonical,occurrenceId:"other-occurrence"},{...canonical,recipientPersonId:"other-person"},
    {...canonical,planRevision:"9"},{...canonical,params:{sunday:"Different"}},{...canonical,assignmentIds:[]}]) {
    const f=recorder();await assert.rejects(()=>enqueuePublicationNotice(f.tx,authorized,notice,clock,
      {async lockCurrent(){return changed;}}),/origin mismatch/);assert.equal(f.records.length,0);
  }
});
test("caller plan/assignment cannot replace canonical many-assignment lineage",async()=>{
  for(const changed of [{...notice,planId:"other-plan"},{...notice,assignmentId:"unrelated-assignment"}]) {
    const f=recorder();await assert.rejects(()=>enqueuePublicationNotice(f.tx,authorized,changed,clock,origins()),/origin mismatch/);
    assert.equal(f.records.length,0);
  }
  const f=recorder();await enqueuePublicationNotice(f.tx,authorized,{...notice,assignmentId:"assignment-b"},clock,origins());
  assert.equal(f.records[0]![17],notice.sourceOutboxId);assert.equal(f.records[0]![19],null);
});


for(const version of ["1","2","3"])test(`publication cancellation enqueue requires exact current v2, candidate ${version}`,async()=>{
  // what_bug_this_catches: enqueue accepts legacy generic event1 with closed {} and later renders undefined.
  const n:PublicationNoticeInput={...notice,template:"cancellation",templateVersion:version,params:{},purpose:"cancellation"};
  const f=recorder();
  if(version!=="2") {
    await assert.rejects(()=>enqueuePublicationNotice(f.tx,authorized,n,clock,origins(n)),/display unavailable/);
    assert.equal(f.records.length,0);
  } else {
    assert.equal((await enqueuePublicationNotice(f.tx,authorized,n,clock,origins(n))).created,true);
    assert.equal(f.records[0]![5],"cancellation");assert.equal(f.records[0]![11],null);assert.equal(f.records[0]![15],2);
    assert.equal(String(f.records[0]![3]),"publication:sunday-a:rider-a:cancellation");
  }
});
test("publication v2 rejects extra params even when canonical origin agrees",async()=>{
  const n:PublicationNoticeInput={...notice,template:"cancellation",templateVersion:"2",params:{sunday:"2026-10-18"},purpose:"cancellation"};
  const f=recorder();await assert.rejects(()=>enqueuePublicationNotice(f.tx,authorized,n,clock,origins(n)),/display unavailable/);
  assert.equal(f.records.length,0);
});
for (const malformed of [[], true, 7, null]) test(`original malformed params ${JSON.stringify(malformed)} are never normalized before enqueue`, async()=>{
  // what_bug_this_catches: object spread changes []/primitives to {}, laundering a malformed canonical record.
  const params = malformed as unknown as Readonly<Record<string, string>>;
  const valid: PublicationNoticeInput = { ...notice, template: "cancellation", templateVersion: "2", params: {}, purpose: "cancellation" };
  for (const value of [{ ...valid, params }, valid]) {
    const f = recorder(); const ordinary = origins(valid);
    const source: PublicationOriginSource = { async lockCurrent(tx, auth, id) {
      const original = await ordinary.lockCurrent(tx, auth, id); return original ? { ...original, params } : null;
    } };
    await assert.rejects(() => enqueuePublicationNotice(f.tx, authorized, value, clock, source)); assert.equal(f.records.length, 0);
  }
});
test("rich assignment version2 cannot enqueue as if it were version1", async()=>{
  // what_bug_this_catches: disclosure omits the stored rich version while rendering then enqueue persists an unsupported version.
  const n = { ...notice, templateVersion: "2" }; const f = recorder();
  await assert.rejects(() => enqueuePublicationNotice(f.tx, authorized, n, clock, origins(n)), /display unavailable/);
  assert.equal(f.records.length, 0);
});
