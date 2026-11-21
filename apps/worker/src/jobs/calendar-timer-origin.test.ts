import type { Tx } from "@seats/db";
import assert from "node:assert/strict";
import { test } from "node:test";
import { runCalendarEventTimerJob } from "./calendar-event-timers.ts";
import { createCalendarTimerOrigin, type CalendarJobGrant, type CalendarOriginSources } from "./calendar-timer-origin.ts";

const id = (n: number) => "84301418-733d-4834-97c8-" + String(n).padStart(12, "0");
const event: CalendarJobGrant = {
  jobId: id(1), tenantId: id(2), topic: "calendar.event_create", sourceTopic: "calendar.event_create",
  outboxId: id(1), occurrenceId: id(3), revision: 1, authorityRevision: "grant-1",
  validUntil: "2026-11-20T16:30:00.000Z",
};
const due: CalendarJobGrant = { ...event, jobId: id(4), topic: "calendar.timer_due" };
const timer = { jobId: due.jobId, tenantId: event.tenantId, outboxId: event.outboxId, occurrenceId: event.occurrenceId,
  revision: 1, clockId: "publish" as const, dueAt: "2026-11-21T14:00:00.000Z", expiresAt: "2026-11-22T14:00:00.000Z" };

function fixture(grant: CalendarJobGrant) {
  const calls: string[] = [];
  const state = { locked: true, live: true, revoked: false, foreignScope: false };
  const tx: Tx = { async query<T>(sql: string, args: readonly unknown[] = []) {
    let rows: unknown[];
    if (sql.includes("seats_lock_worker_authority")) {
      calls.push("lock"); rows = [{ locked: state.locked }];
    } else if (sql.includes("set_config")) {
      calls.push("scope"); assert.deepEqual(args, [event.tenantId]);
      rows = state.foreignScope ? [] : [{ tenant: event.tenantId }];
    } else if (sql.includes("AS matches")) {
      rows = [{ matches: true }];
    } else if (sql.includes("JOIN command_receipt")) {
      rows = [{ occurrence_id: event.occurrenceId, current_revision: 2, revision: 1,
        intent: event.sourceTopic, status: "scheduled", payload: { invalidatePreviousRevision: null } }];
    } else if (sql.includes("domain_outbox")) {
      calls.push("outbox"); assert.match(sql, /FOR SHARE OF b/);
      assert.deepEqual(args, [event.tenantId, event.outboxId, event.sourceTopic, event.occurrenceId, "1"]);
      rows = [{ matched: true }];
    } else if (sql.includes("public.event_timer")) {
      calls.push("ledger");
      const key = [timer.tenantId, timer.outboxId, timer.occurrenceId, timer.revision, timer.clockId, timer.dueAt, timer.expiresAt];
      rows = args.length === key.length && args.every((v, i) => v === key[i]) ? [{ matched: true }] : [];
    } else {
      assert.match(sql, /clock_timestamp\(\)/); assert.deepEqual(args, [event.validUntil]);
      calls.push("expiry"); rows = [{ live: state.live }];
    }
    return rows as T[];
  } };
  const sources: CalendarOriginSources = {
    async currentJob(actual, key) {
      calls.push("authority"); assert.equal(actual, tx); assert.equal(key, grant.jobId);
      return state.revoked ? null : grant;
    },
    async dueJob(actual, key) {
      calls.push("due-job"); assert.equal(actual, tx); assert.equal(key, due.jobId); return timer;
    },
  };
  return { tx, sources, state, calls };
}

test("authority mutex precedes every canonical read, including recheck of historical origin", async () => {
  const f = fixture(event), read = createCalendarTimerOrigin(f.sources);
  const first = await read(f.tx, event);
  assert.equal(first?.revision, 1);
  assert.deepEqual(f.calls, ["lock", "authority", "scope", "outbox", "expiry"]);
  // The committed consumer owns supersession. A later occurrence revision does not revoke its old job.
  assert.deepEqual(await read(f.tx, event), first);
  f.state.revoked = true;
  assert.equal(await read(f.tx, event), null);
  assert.deepEqual(f.calls.slice(-2), ["lock", "authority"]);
});

test("foreign tenant, failed lock, foreign context and expired lease fail closed", async () => {
  const f = fixture(event), read = createCalendarTimerOrigin(f.sources);
  assert.equal(await read(f.tx, { ...event, tenantId: id(8) }), null);
  f.state.locked = false;
  assert.equal(await read(f.tx, event), null);
  assert.equal(f.calls.at(-1), "lock");
  f.state.locked = true; f.state.foreignScope = true;
  assert.equal(await read(f.tx, event), null);
  assert.equal(f.calls.at(-1), "scope");
  f.state.foreignScope = false; f.state.live = false;
  assert.equal(await read(f.tx, event), null);
});

test("early due job retains exact durable schedule for the consumer's due-time check", async () => {
  const f = fixture(due), read = createCalendarTimerOrigin(f.sources);
  const {jobId, ...expected} = timer;
  assert.deepEqual((await read(f.tx, due))?.timer, expected);
  assert.deepEqual(f.calls, ["lock", "authority", "scope", "outbox", "due-job", "ledger", "expiry"]);
  for (const forged of [{jobId: id(7)}, {revision: 2}, {dueAt: timer.expiresAt}, {clockId: "driver_ask" as const}]) {
    f.sources.dueJob = async () => ({ ...timer, ...forged });
    assert.equal(await read(f.tx, due), null);
  }
});

test("missing canonical sources cannot authorize a delivery", async () => {
  const f = fixture(due);
  await assert.rejects(createCalendarTimerOrigin()(f.tx, due), /job authority unavailable/);
  delete f.sources.dueJob;
  await assert.rejects(createCalendarTimerOrigin(f.sources)(f.tx, due), /due-job source unavailable/);
});

test("authorized superseded job drains through the callable after final authority check and commit", async () => {
  const f = fixture(due);
  const result = await runCalendarEventTimerJob({
    currentOrigin: createCalendarTimerOrigin(f.sources),
    async transaction(work) {
      const outcome = await work(f.tx);
      f.calls.push("commit");
      return outcome;
    },
    async acknowledge() { f.calls.push("ack"); },
  }, due);
  assert.equal(result, "superseded");
  assert.equal(f.calls.filter(call => call === "authority").length, 2);
  assert.deepEqual(f.calls.slice(-3), ["expiry", "commit", "ack"]);
});

test("resolver-owned values can change while SQL runs without changing the checked origin", async () => {
  const sharedGrant = { ...due };
  const sharedTimer = { ...timer };
  const f = fixture(sharedGrant);
  f.sources.dueJob = async () => sharedTimer;
  const query = f.tx.query.bind(f.tx);
  f.tx.query = async function<T extends Record<string, unknown>>(sql: string, args?: readonly unknown[]) {
    const result = await query<T>(sql, args);
    if (sql.includes("domain_outbox")) sharedGrant.authorityRevision = "replacement";
    if (sql.includes("public.event_timer")) sharedTimer.dueAt = sharedTimer.expiresAt;
    return result;
  };
  const origin = await createCalendarTimerOrigin(f.sources)(f.tx, due);
  assert.equal(origin?.authorityRevision, due.authorityRevision);
  const { jobId, ...checkedTimer } = timer;
  assert.deepEqual(origin?.timer, checkedTimer);
});
