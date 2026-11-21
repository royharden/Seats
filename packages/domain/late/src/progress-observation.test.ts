import assert from "node:assert/strict";
import { test } from "node:test";
import { createDriverProgressStore, type ProgressCommand, type ProgressRecorded } from "./progress-observation.ts";
import { withConfirmedLateTransaction, type LatePool } from "./postgres.ts";
import { scriptedDb, ids, scope, before } from "./postgres.fixture.ts";

// Scripted transport, NOT a PostgreSQL parser, RLS/ACL test or mounted authority.
// Real current-purpose authorization/rechecks and terminal fencing execute.
const rider = ids.otherRequest, secondRider = ids.otherAssignment;
function fixture(direction: "outbound" | "return" = "outbound") {
  const base = scriptedDb();
  let progress = 2, tenantVersion = 19, serial = 100;
  let events: Record<string, unknown>[] = [];
  let receipts: Record<string, { payload_digest: string; result: ProgressRecorded }> = {};
  const calls: { sql: string; args: readonly unknown[] }[] = [];
  const state = { active: true, memberActive: true, isolation: "read committed", wrongStop: false,
    failTag: "", resourceChanged: false, duplicateHistory: false, advanceRace: false, receiptRace: false };
  let onQuery: ((sql: string) => void) | null = null;
  const pool: LatePool = { async connect() {
    const original = await base.pool.connect();
    let saved = structuredClone({ progress, tenantVersion, events, receipts });
    return { release: destroy => original.release(destroy),
      async query<T extends Record<string, unknown>>(sql: string, args: readonly unknown[] = []) {
        calls.push({ sql, args });
        onQuery?.(sql);
        if (sql.startsWith("BEGIN")) saved = structuredClone({ progress, tenantVersion, events, receipts });
        if (sql === "ROLLBACK") ({ progress, tenantVersion, events, receipts } = structuredClone(saved));
        const tag = /\/\* ([\w:-]+) \*\//.exec(sql)?.[1];
        if (tag && tag === state.failTag) throw new Error(`scripted failure: ${tag}`);
        let rows: Record<string, unknown>[] | null = null;
        if (sql.includes("FROM membership m")) rows = [{ capabilities: ["member"], version: tenantVersion, membership_revision: "1" }];
        if (tag === "progress:isolation") rows = [{ isolation: state.isolation }];
        if (tag === "progress:source") rows = state.active && args[0] === scope.tenantId && args[1] === scope.occurrenceId
          && args[2] === ids.assignment && args[3] === direction && args[4] === ids.actor ? [{
            assignment_id: ids.assignment, route_id: state.resourceChanged ? ids.otherAssignment : ids.offer,
            request_id: ids.request, supply_offer_id: ids.supply, direction, driver_id: ids.actor, vehicle_id: ids.vehicle,
            plan_id: ids.plan, plan_revision: 1, occurrence_revision: 4, input_version: 7, progress_version: progress,
          }] : [];
        if (["progress:occurrence-lock","progress:request-lock","progress:supply-lock"].includes(tag ?? "")) rows = [];
        if (tag === "progress:members") rows = [rider,secondRider].map(person_id => ({ person_id, rider_active: state.memberActive }));
        if (tag === "progress:history") rows = structuredClone(state.duplicateHistory && events.length ? [...events,events[0]!] : events);
        if (tag === "progress:stop") rows = !state.wrongStop && [0,1,2].includes(Number(args[2])) ? [{ position: args[2] }] : [];
        if (tag === "progress:receipt") rows = receipts[String(args[2])] ? [structuredClone(receipts[String(args[2])]!)] : [];
        if (tag === "progress:advance") {
          rows = state.advanceRace || args[4] !== progress ? [] : [{ progress_version: ++progress }];
        }
        if (tag === "progress:tenant-advance") rows = args[1] === tenantVersion ? [{ version: ++tenantVersion }] : [];
        if (tag === "progress:append") {
          events.push({ command_id: args[6], actor_id: args[7], kind: args[8], stop_position: args[9],
            person_id: args[10], occurrence_revision: args[11], input_version: args[12], plan_revision: args[13],
            progress_version: args[14], authority_revision: args[15], recorded_at: before });
          rows = [{ command_id: args[6] }];
        }
        if (tag === "progress:receipt-write") {
          if (state.receiptRace) throw new Error("receipt uniqueness conflict");
          receipts[String(args[2])] = { payload_digest: String(args[3]), result: JSON.parse(String(args[4])) as ProgressRecorded };
          rows = [{ command_id: args[2] }];
        }
        return rows === null ? original.query<T>(sql,args) : { rows: rows as T[] };
      } };
  } };
  const store = createDriverProgressStore({ userId: ids.actor, sessionId: ids.session });
  function command(kind: ProgressCommand["action"]["kind"], personId = rider, stopPosition = 0): ProgressCommand {
    return { assignmentId: ids.assignment, direction, commandId: `10000000-0000-4000-8000-${String(serial++).padStart(12,"0")}`,
      expectedOccurrenceRevision: 4, expectedInputVersion: 7, expectedProgressVersion: progress, expectedPlanRevision: 1,
      action: kind === "arrived" || kind === "departed" ? { kind, stopPosition } : { kind, stopPosition, personId } };
  }
  const record = (input: ProgressCommand, requested = scope) => withConfirmedLateTransaction(pool, db => store.record(db, requested, input));
  const read = () => withConfirmedLateTransaction(pool, db => store.read(db, scope, { assignmentId: ids.assignment, direction }));
  return { state, base, pool, store, calls, command, record, read, events: () => events, progress: () => progress,
    hook: (callback: (sql: string) => void) => { onQuery = callback; } };
}

// what_bug_this_catches: arrived/not-here/timer/navigation cannot manufacture
// boarded or not-boarded facts, return cancellation, attendance, or route allow.
for (const direction of ["outbound", "return"] as const) {
  test(`explicit driver events retain truthful distinct state (${direction})`, async () => {
    const f = fixture(direction);
    assert.equal((await f.read())!.people[0]!.latest, "unknown");
    assert.equal((await f.record(f.command("arrived"))).code, "recorded");
    assert.equal((await f.record(f.command("not_here"))).code, "recorded");
    let observed = (await f.read())!;
    assert.equal(observed.people.find(p => p.personId === rider)!.latest, "unknown");
    assert.equal((await f.record(f.command("boarded"))).code, "recorded");
    assert.equal((await f.record(f.command("not_boarded",secondRider))).code, "recorded");
    observed = (await f.read())!;
    assert.deepEqual(observed.people.map(p => p.latest), ["boarded","not_boarded"]);
    assert.equal(observed.qualification, "unqualified"); assert.equal(observed.qualifiedBounds, null);
    assert.equal(observed.events.length, 4);
    assert.ok(f.events().every(e => e.actor_id === ids.actor && e.recorded_at === before));
    assert.equal((await f.record(f.command("departed"))).code, "recorded");
    assert.equal((await f.read())!.location, null, "between-stop origin is unknown, not the morning origin");
    assert.equal((await f.record(f.command("arrived",rider,1))).code, "recorded");
    assert.equal((await f.record(f.command("alighted",rider,1))).code, "recorded");
    assert.equal((await f.read())!.people[0]!.latest, "alighted");
    assert.ok(!f.calls.some(c => /UPDATE\s+(request_leg|dispatch_assignment_leg)|INSERT INTO domain_outbox|attendance/i.test(c.sql)));
    assert.ok(f.calls.filter(c => c.sql.includes("progress:append")).every(c => c.args[5] === direction));
  });
}

test("exact retry returns one immutable event; changed action under same command conflicts", async () => {
  const f = fixture(), c = f.command("arrived");
  const first = await f.record(c);
  assert.equal(first.code,"recorded");
  assert.deepEqual(await f.record(c), { ...first, replay: true });
  assert.deepEqual(await f.record({ ...c, action: { kind: "arrived",stopPosition: 1 } }), { code: "idempotency_conflict" });
  assert.equal(f.events().length,1); assert.equal(f.progress(),3);
});

for (const field of ["expectedOccurrenceRevision","expectedInputVersion","expectedProgressVersion","expectedPlanRevision"] as const) {
  test(`stale ${field} never overwrites newer progress`, async () => {
    const f = fixture(), c = f.command("arrived"); c[field]++;
    assert.deepEqual(await f.record(c), { code: "version_conflict" });
    assert.equal(f.events().length,0); assert.equal(f.progress(),2);
  });
}
for (const denial of ["foreign-tenant","foreign-occurrence","foreign-assignment","wrong-driver","wrong-direction","inactive","inactive-rider","removed-session","wrong-stop"] as const) {
  test(`stored source denies ${denial} without writes`, async () => {
    const f = fixture(), c = f.command("arrived");
    let requested = { ...scope };
    if (denial === "foreign-tenant") requested.tenantId = ids.otherRequest;
    if (denial === "foreign-occurrence") requested.occurrenceId = ids.otherRequest;
    if (denial === "foreign-assignment") c.assignmentId = ids.otherAssignment;
    if (denial === "wrong-driver") f.base.state.actor = ids.otherRequest;
    if (denial === "wrong-direction") c.direction = "return";
    if (denial === "inactive") f.state.active = false;
    if (denial === "inactive-rider") f.state.memberActive = false;
    if (denial === "removed-session") f.base.state.sourceCurrent = false;
    if (denial === "wrong-stop") f.state.wrongStop = true;
    assert.deepEqual(await f.record(c,requested), { code: "forbidden" });
    assert.equal(f.events().length,0); assert.equal(f.progress(),2);
  });
}

test("a caller's person array/foreign identity cannot supply stored party membership", async () => {
  const f = fixture(); await f.record(f.command("arrived"));
  assert.deepEqual(await f.record(f.command("boarded",ids.vehicle)), { code: "forbidden" });
  assert.equal(f.events().length,1);
});
for (const kind of ["boarded","not_boarded","not_here","alighted","departed"] as const) {
  test(`${kind} without explicit current arrived observation cannot invent origin`, async () => {
    const f = fixture();
    assert.deepEqual(await f.record(f.command(kind)), { code: "invalid_transition" });
    assert.equal(f.events().length,0);
  });
}
for (const kind of ["navigation","timer","rider-arrival","completed"] as const) {
  test(`unsupported ${kind} cannot become a driver progress fact`, async () => {
    const f = fixture(), c = f.command("arrived");
    (c.action as { kind: string }).kind = kind;
    assert.deepEqual(await f.record(c), { code: "invalid" });
    assert.ok(f.calls.every(c => c.sql.startsWith("BEGIN") || c.sql === "COMMIT"));
  });
}

test("not-here preserves boarded; not-boarded cannot silently undo boarded", async () => {
  const f = fixture(); await f.record(f.command("arrived")); await f.record(f.command("boarded"));
  await f.record(f.command("not_here"));
  assert.equal((await f.read())!.people[0]!.latest,"boarded");
  assert.deepEqual(await f.record(f.command("not_boarded")), { code: "invalid_transition" });
  assert.deepEqual(await f.record(f.command("boarded")), { code: "invalid_transition" });
});

for (const fault of ["progress:tenant-advance","progress:append","progress:receipt-write"] as const) {
  test(`SQL failure ${fault} rolls back revision, event and receipt together`, async () => {
    const f = fixture(); f.state.failTag = fault;
    await assert.rejects(f.record(f.command("arrived")), /scripted failure/);
    assert.equal(f.progress(),2); assert.equal(f.events().length,0);
    assert.ok(f.calls.some(c => c.sql === "ROLLBACK"));
  });
}
test("lost revision CAS aborts rather than recording onto an unowned version", async () => {
  const f = fixture(); f.state.advanceRace = true;
  await assert.rejects(f.record(f.command("arrived")), /revision race/);
  assert.equal(f.events().length,0);
});
test("cross-occurrence receipt uniqueness conflict rolls the whole observation back", async () => {
  const f = fixture(); f.state.receiptRace = true;
  await assert.rejects(f.record(f.command("arrived")), /uniqueness/);
  assert.equal(f.progress(),2); assert.equal(f.events().length,0);
});

test("original authority revoked at final await denies before any revision/event write", async () => {
  const f = fixture();
  f.hook(sql => { if (sql.includes("progress:stop")) f.base.state.sourceCurrent = false; });
  assert.deepEqual(await f.record(f.command("arrived")), { code: "forbidden" });
  assert.equal(f.events().length,0); assert.equal(f.progress(),2);
});
// what_bug_this_catches: an original session or assignment can cease to be
// current during awaited writes. Our own tenant CAS legitimately stales the old
// grant, so use genuine reauthorization, never cloning/relabeling that grant.
for (const change of ["session-unavailable", "assignment-inactive", "actor-relinked"] as const) {
  test(`post-write ${change} rolls back the entire observation`, async () => {
    const f = fixture();
    f.hook(sql => {
      if (!sql.includes("progress:receipt-write")) return;
      if (change === "session-unavailable") f.base.state.sourceCurrent = false;
      if (change === "assignment-inactive") f.state.active = false;
      if (change === "actor-relinked") f.base.state.actor = ids.otherRequest;
    });
    await assert.rejects(f.record(f.command("arrived")), /progress.*(authority|source).*rollback/);
    assert.equal(f.events().length,0); assert.equal(f.progress(),2);
    assert.ok(f.calls.some(c => c.sql === "ROLLBACK"));
  });
}
test("command is captured before current-source awaits and resources are reread", async () => {
  const f = fixture(), c = f.command("arrived");
  f.hook(sql => { if (sql.includes("progress:occurrence-lock")) c.action.stopPosition = 2; });
  assert.equal((await f.record(c)).code,"recorded");
  assert.equal(f.events()[0]!.stop_position,0);
  const changed = fixture();
  changed.hook(sql => { if (sql.includes("progress:occurrence-lock")) changed.state.resourceChanged = true; });
  assert.deepEqual(await changed.record(changed.command("arrived")), { code: "forbidden" });
});
test("corrupt history and unsupported isolation fail closed", async () => {
  const f = fixture(); await f.record(f.command("arrived")); f.state.duplicateHistory = true;
  await assert.rejects(f.read(), /invalid stored progress/);
  const rr = fixture(); rr.state.isolation = "repeatable read";
  await assert.rejects(rr.record(rr.command("arrived")), /READ COMMITTED/);
});
test("canonical authority/occurrence/input/request/supply/resource order precedes append", async () => {
  const f = fixture(); await f.record(f.command("arrived"));
  const at = (text: string) => f.calls.findIndex(c => c.sql.includes(text));
  const ordered = ["seats_lock_current_authority","progress:occurrence-lock","seats:occ-input:","progress:request-lock",
    "progress:supply-lock","seats:resource:","progress:advance","progress:append","progress:receipt-write"];
  assert.ok(ordered.every((v,i) => at(v) >= 0 && (i === 0 || at(ordered[i-1]!) < at(v))));
  const resources = f.calls.filter(c => c.sql.includes("seats:resource:"));
  assert.deepEqual(resources.map(c => c.args[0]), ["driver","vehicle"]);
});
test("retained progress operation cannot escape confirmed transaction lifetime", async () => {
  const f = fixture(); let saved: Parameters<typeof f.store.read>[0] | undefined;
  await withConfirmedLateTransaction(f.pool, async db => { saved = db; });
  await assert.rejects(f.store.read(saved!,scope,{ assignmentId: ids.assignment,direction:"outbound" }), /not active/);
});
