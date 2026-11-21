import assert from "node:assert/strict";
import { test } from "node:test";
import { changePublishedRide, type PublishedChange } from "./changes-postgres.ts";
import { writeLateNotices, type LateNotice, type LateSql, type LatePool } from "./postgres.ts";
import { scriptedDb, ids, scope, source, notice } from "./postgres.fixture.ts";

// Scripted SQL control of orchestration only; actual mutex/session/RLS races NOTRUN.
const base = { commandId: ids.command, expectedInputVersion: 7, expectedOccurrenceRevision: 4, expectedTenantVersion: 19 };
const commands: PublishedChange[] = [
  { ...base, kind: "cancel_request", requestId: ids.request, direction: "outbound" },
  { ...base, kind: "withdraw_offer", supplyOfferId: ids.supply },
  { ...base, kind: "revise_pickup", requestId: ids.request, pickupSnapshotId: ids.otherRequest },
];

// what_bug_this_catches: snapshot the entire notice collection at BOTH trusted
// policy handoffs, not later after reauthorization/resource/SQL awaits. Paired
// unchanged and retained-caller mutation controls are scripted protocol evidence.
for (const handoff of ["validate", "pickup"] as const) for (const mutate of [false, true]) {
  test(`notice batch snapshot policy ${handoff} mutation=${mutate} preserves authorized batch`, async () => {
    const f = scriptedDb();
    const purpose = handoff === "validate" ? "cancellation" as const : "assignment" as const;
    const first = { ...notice(), logicalKey: "policy-first", purpose, params: { label: "first" } };
    const second = { ...notice(), logicalKey: "policy-second", purpose, params: { label: "second" },
      assignmentIds: [ids.assignment, ids.otherAssignment] };
    const authorized = [first, second];
    const expected = structuredClone(authorized);
    let returned = false;
    if (handoff === "validate") {
      const original = f.changes.validate;
      f.changes.validate = async (...args) => {
        const result = await original(...args); returned = true;
        return { ...result, notices: authorized };
      };
    } else {
      const original = f.changes.publishPickup;
      f.changes.publishPickup = async (...args) => {
        const result = await original(...args); returned = true;
        return { ...result, notices: authorized };
      };
    }
    let arrived!: () => void; let resume!: () => void; let paused = false;
    const atAwait = new Promise<void>(resolve => { arrived = resolve; });
    const wait = new Promise<void>(resolve => { resume = resolve; });
    const pool: LatePool = { async connect() { const connection = await f.pool.connect(); return {
      ...connection, async query<T extends Record<string, unknown>>(sql: string, args?: readonly unknown[]) {
        if (returned && !paused) { paused = true; arrived(); await wait; }
        return connection.query<T>(sql, args);
      },
    }; } };
    const pending = changePublishedRide(pool, scope, source, commands[handoff === "validate" ? 0 : 2]!, f.changes);
    await atAwait;
    try {
      if (mutate) {
        second.recipientPersonId = ids.otherRequest; second.contactRevision = "999";
        second.template = "changed-after-policy"; second.params.label = "mutated-in-place";
        second.assignmentIds.splice(0, 2, ids.otherRequest);
        authorized.reverse(); authorized.push({ ...notice(), logicalKey: "policy-injected", purpose, params: { label: "extra" } });
      }
    } finally { resume(); }
    assert.equal((await pending).code, "committed");
    const payloads = f.data().outboxes as Record<string, unknown>[];
    assert.equal(payloads.length, 2);
    for (const [i, n] of expected.entries()) {
      assert.equal(payloads[i]!.logicalKey, n.logicalKey);
      assert.equal(payloads[i]!.recipientPersonId, n.recipientPersonId);
      assert.equal(payloads[i]!.contactRevision, n.contactRevision);
      assert.equal(payloads[i]!.template, n.template);
      assert.deepEqual(payloads[i]!.params, n.params);
      assert.deepEqual(payloads[i]!.assignmentIds, n.assignmentIds);
    }
    assert.equal(Object.keys(f.data().receipts).length, 1);
  });
}
for (const command of commands) {
  test(`published-change current authority positive ${command.kind} retains exactly one receipt`, async () => {
    const f = scriptedDb();
    assert.equal((await changePublishedRide(f.pool, scope, source, command, f.changes)).code, "committed");
    assert.equal(Object.keys(f.data().receipts).length, 1); assert.equal(f.data().outboxes.length, 1);
  });
  for (const boundary of ["validate", "notice", "receipt"] as const) {
    for (const loss of ["source", "purpose"] as const) {
      test(`published-change current authority ${command.kind} ${loss} lost during ${boundary} rolls back`, async () => {
        const f = scriptedDb();
        const revoke = () => { if (loss === "source") f.state.actor = null; else f.state.authorized = false; };
        let pool: LatePool = f.pool;
        if (boundary === "validate") {
          const original = f.changes.validate;
          f.changes.validate = async (...args) => { const result = await original(...args); revoke(); return result; };
        } else {
          const marker = boundary === "notice" ? "late:notice-lineage" : "late-change:receipt-write";
          pool = { async connect() { const connection = await f.pool.connect(); return {
            ...connection,
            async query<T extends Record<string, unknown>>(sql: string, args?: readonly unknown[]) {
              const result = await connection.query<T>(sql, args);
              if (sql.includes(marker)) revoke();
              return result;
            },
          }; } };
        }
        await assert.rejects(changePublishedRide(pool, scope, source, command, f.changes), /published change authority changed/);
        assert.equal(f.data().cancelled, false); assert.equal(f.data().withdrawn, false);
        assert.deepEqual(f.data().revoked, []); assert.deepEqual(f.data().held, []);
        assert.deepEqual(f.data().outboxes, []); assert.deepEqual(f.data().acceptedEvents, []);
        assert.equal(Object.keys(f.data().receipts).length, 0);
        assert.equal(f.data().inputVersion, 7); assert.equal(f.data().tenantVersion, 19);
      });
    }
  }
}

for (const loss of ["source", "purpose"] as const) {
  test(`published-change current authority ${loss} lost inside pickup writer rolls back its staged effects`, async () => {
    const f = scriptedDb(); const original = f.changes.publishPickup;
    f.changes.publishPickup = async (...args) => {
      const result = await original(...args);
      f.data().revoked.push(ids.assignment); // Model a writer's staged mutation.
      if (loss === "source") f.state.actor = null; else f.state.authorized = false;
      return result;
    };
    await assert.rejects(changePublishedRide(f.pool, scope, source, commands[2]!, f.changes), /published change authority changed/);
    assert.deepEqual(f.data().revoked, []); assert.deepEqual(f.data().outboxes, []);
    assert.equal(Object.keys(f.data().receipts).length, 0);
  });
}

// Canonical notice tests use a SCRIPTED transport, not a PostgreSQL parser/engine.
function richNoticeDb(overrides: { foreignPlan?: boolean; foreignAssignment?: boolean; old?: boolean } = {}) {
  const calls: { sql: string; args: readonly unknown[] }[]=[];
  const n={...notice(),recipientKind:"member" as const,planRevision:overrides.old?"2":"1"};
  const db:LateSql={async query<T extends Record<string,unknown>>(sql:string,args:readonly unknown[]=[]){
    calls.push({sql,args});let rows:Record<string,unknown>[]=[];
    if(sql.includes("late:notice-plan"))rows=[{plan_id:ids.plan,plan_revision:overrides.foreignPlan?9:Number(n.planRevision),occurrence_revision:4}];
    if(sql.includes("late:notice-subject-scope"))rows=(args[3] as string[]).map(person_id=>({person_id,driver_person_id:ids.actor}));
    if(sql.includes("late:notice-scope"))rows=(args[2] as string[]).map((id)=>({assignment_id:overrides.foreignAssignment?ids.otherRequest:id,
      tenant_id:ids.tenant,occurrence_id:ids.occurrence,route_id:ids.vehicle,
      plan_id:overrides.old?ids.otherRequest:ids.plan,plan_revision:1,active:!overrides.old}));
    return {rows:rows as T[]};
  }};return {db,calls,n};
}
test("rich late notice uses canonical source envelope and six-column linkage",async()=>{
  const f=richNoticeDb();await writeLateNotices(f.db,scope,4,ids.plan,ids.command,[f.n]);
  const write=f.calls.find(c=>c.sql.includes("late:notice"+" */"))!;
  const payload=JSON.parse(String(write.args[3]));
  assert.ok(write.sql.includes("'messaging.dispatch'"));assert.equal(payload.eventType,"dispatch.publication_notice");
  assert.equal(payload.messagingPurpose,"messaging.dispatch");assert.equal(payload.planId,ids.plan);
  assert.equal(payload.outboxId,write.args[1]);assert.deepEqual(payload.permittedPersonIds,[ids.actor]);
  assert.equal(payload.recipientKind,"member");
  const link=f.calls.find(c=>c.sql.includes("late:notice-assignment"))!;
  assert.ok(link.sql.includes("source_outbox_id,assignment_id,route_id,plan_id,plan_revision"));
  assert.deepEqual(link.args,[ids.tenant,write.args[1],ids.assignment,ids.vehicle,ids.plan,1]);
});

test("late notice rejects foreign about-subject, omitted display identity and forged driver audience",async()=>{
  for(const kind of ["foreign","display","driver"] as const){const f=richNoticeDb();
    if(kind==="display")f.n.displayedSubjectIds=[];
    const query=f.db.query.bind(f.db);
    f.db.query=async<T extends Record<string,unknown>>(sql:string,args:readonly unknown[]=[])=>sql.includes("late:notice-subject-scope")
      ? {rows:[{person_id:kind==="foreign"?ids.otherAssignment:f.n.aboutPersonIds[0],driver_person_id:kind==="driver"?ids.otherAssignment:ids.actor}] as unknown as T[]}
      :query<T>(sql,args);
    await assert.rejects(writeLateNotices(f.db,scope,4,ids.plan,ids.command,[f.n]),/notice/);
    assert.equal(f.calls.some(c=>c.sql.includes("INSERT INTO domain_outbox")),false);
  }
});
for(const failure of ["foreign-plan","foreign-assignment"] as const)test(`rich late notice rejects ${failure} before emitting intent`,async()=>{
  const f=richNoticeDb({foreignPlan:failure==="foreign-plan",foreignAssignment:failure==="foreign-assignment"});
  await assert.rejects(writeLateNotices(f.db,scope,4,ids.plan,ids.command,[f.n]),/notice/);
  assert.equal(f.calls.some(c=>c.sql.includes("INSERT INTO domain_outbox")),false);
});
test("rich late cancellation links both legs including an older inactive assignment plan",async()=>{
  const f=richNoticeDb({old:true});const n={...f.n,purpose:"cancellation" as const,assignmentIds:[ids.assignment,ids.otherAssignment]};
  await writeLateNotices(f.db,scope,4,ids.plan,ids.command,[n]);
  const links=f.calls.filter(c=>c.sql.includes("late:notice-assignment"));assert.equal(links.length,2);
  assert.deepEqual(links.map(c=>c.args.slice(2)),[[ids.assignment,ids.vehicle,ids.otherRequest,1],[ids.otherAssignment,ids.vehicle,ids.otherRequest,1]]);
});
test("rich late fresh assignment cannot bind an older inactive plan",async()=>{
  const f=richNoticeDb({old:true});await assert.rejects(writeLateNotices(f.db,scope,4,ids.plan,ids.command,[f.n]),/notice/);
});
function sourceOrigin() {
 const n={...notice(),recipientKind:"member",purpose:"assignment",template:"assignment"};
 return {tenant_id:ids.tenant,occurrence_id:ids.occurrence,plan_id:ids.plan,outbox_id:ids.prompt,
  logical_key:n.logicalKey,recipient_person_id:ids.actor,contact_revision:n.contactRevision,
  consent_revision:n.consentRevision,recipient_authority_revision:n.recipientAuthorityRevision,
  template:n.template,template_version:n.templateVersion,locale:n.locale,purpose:n.purpose,params:n.params,expires_at:null as Date|null,
  plan_revision:1,occurrence_revision:4,intent:"messaging.dispatch",payload:{...n,planId:ids.plan,outboxId:ids.prompt,
  eventType:"dispatch.publication_notice",messagingPurpose:"messaging.dispatch",permittedPersonIds:[ids.actor]}};
}
for(const failure of ["none","foreign-source","foreign-plan","foreign-assignment","foreign-route","foreign-tenant","wrong-intent","wrong-template","wrong-params","cancellation","bothlegs-older-cancellation","foreign-recipient","foreign-locale","foreign-contact","foreign-consent","foreign-authority","missing-source","missing-bindings","valid-expiry","wrong-expiry"] as const)
 test(`rich late source binding ${failure} before superseding notice`,async()=>{
  const f=scriptedDb();const origin=sourceOrigin();
  if(failure==="foreign-source")origin.payload.outboxId=ids.otherRequest;
  if(failure==="foreign-plan")origin.payload.planId=ids.otherRequest;
  if(failure==="foreign-assignment")origin.payload.assignmentIds=[ids.otherAssignment];
  if(failure==="foreign-tenant")origin.payload.tenantId=ids.otherRequest;
  if(failure==="wrong-intent")origin.intent="dispatch.publication";
  if(failure==="wrong-template")origin.payload.template="foreign";
  if(failure==="wrong-params")origin.payload.params={foreign:"value"};
  if(failure==="cancellation"||failure==="bothlegs-older-cancellation"){origin.purpose="cancellation";origin.payload.purpose="cancellation";}
  if(failure==="bothlegs-older-cancellation")origin.payload.assignmentIds=[ids.assignment,ids.otherAssignment];
  if(failure==="foreign-recipient")origin.payload.recipientPersonId=ids.otherRequest;
  if(failure==="foreign-locale")origin.payload.locale="es";
  if(failure==="foreign-contact")origin.payload.contactRevision="foreign";
  if(failure==="foreign-consent")origin.payload.consentRevision="foreign";
  if(failure==="foreign-authority")origin.payload.recipientAuthorityRevision="foreign";
  if(failure==="valid-expiry"||failure==="wrong-expiry"){
    origin.purpose="changed_assignment";origin.payload.purpose="changed_assignment";
    origin.expires_at=new Date("2026-10-15T18:00:00.123Z");
    origin.payload.expiresAt=failure==="valid-expiry"?origin.expires_at.toISOString():"2026-10-15T18:00:00.124Z";
  }
  let sourceChecks=0;let holds=0;
  const pool:LatePool={async connect(){const c=await f.pool.connect();return {...c,async query<T extends Record<string,unknown>>(sql:string,args?:readonly unknown[]){
    if(sql.includes("late-change:notice-links"))return {rows:[{source_outbox_id:ids.prompt}] as unknown as T[]};
    if(sql.includes("late-change:notice-origin")){sourceChecks++;return {rows:(failure==="missing-source"?[]:[origin]) as unknown as T[]};}
    if(sql.includes("late-change:notice-bindings"))return {rows:(failure==="missing-bindings"?[]:origin.payload.assignmentIds.map(assignment_id=>({assignment_id,route_id:ids.vehicle,
      plan_id:failure==="bothlegs-older-cancellation"?ids.otherRequest:ids.plan,plan_revision:1}))) as unknown as T[]};
    if(sql.includes("late-change:notice-assignment"))return {rows:(failure==="foreign-route"?[]:[{assignment_id:args?.[2]}]) as unknown as T[]};
    if(sql.includes("late-change:hold"))holds++;
    return c.query<T>(sql,args);
  }};}};
  const run=()=>changePublishedRide(pool,scope,source,commands[0]!,f.changes);
  if(["none","cancellation","bothlegs-older-cancellation","valid-expiry"].includes(failure)){
    assert.equal((await run()).code,"committed");assert.equal(sourceChecks,1);assert.equal(holds,failure.includes("cancellation")?0:1);
  }else{
    await assert.rejects(run(),/notice/);assert.equal(f.data().cancelled,false);assert.deepEqual(f.data().outboxes,[]);
    assert.equal(Object.keys(f.data().receipts).length,0);
  }
 });

test("rich late notice snapshots server tuple before awaited SQL",async()=>{
  const f=richNoticeDb();const original=f.db.query.bind(f.db);let once=false;
  const db:LateSql={async query<T extends Record<string,unknown>>(sql:string,args?:readonly unknown[]){
    const result=await original<T>(sql,args);
    if(!once){once=true;f.n.assignmentIds=[ids.otherRequest];f.n.recipientPersonId=ids.otherRequest;f.n.params={foreign:"value"};}
    return result;
  }};
  await writeLateNotices(db,scope,4,ids.plan,ids.command,[f.n]);
  const row=f.calls.find(c=>c.sql.includes("INSERT INTO domain_outbox"))!;const payload=JSON.parse(String(row.args[3]));
  assert.equal(payload.recipientPersonId,ids.actor);assert.deepEqual(payload.assignmentIds,[ids.assignment]);assert.deepEqual(payload.params,{});
});
