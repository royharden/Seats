import assert from "node:assert/strict";
import { test } from "node:test";
import type { Tx } from "@seats/db";
import { storedCalendarOriginSources } from "./calendar-timer-stored-origin.ts";

const job = "00000000-0000-4000-8000-000000000001";
const grant = "00000000-0000-4000-8000-000000000002";
const proof = "1a".repeat(32);
const frame = {jobId: job, authorityRevision: grant, tenantId: "tenant", topic: "calendar.timer_due",
  outboxId: "source", occurrenceId: "occurrence", revision: 1, sourceTopic: "calendar.event_create",
  validUntil: "2026-11-20T18:00:00Z", clockId: "publish", dueAt: "2026-11-20T17:00:00.000Z",
  expiresAt: "2026-11-20T19:00:00.000Z"};

function fixture() {
  const state = { rows: [{origin: {...frame}}], reads: 0 };
  const tx: Tx = { async query<T>(sql: string, args: readonly unknown[] = []) {
    state.reads++;
    assert.match(sql, /public\.seats_current_calendar_job/);
    assert.deepEqual(args, [job, grant, proof]);
    return state.rows as T[];
  } };
  return { tx, state, source: storedCalendarOriginSources(job, grant, proof) };
}

test("exact selected attempt re-reads the restricted RPC for each lookup and observes revocation", async () => {
  const {tx, state, source} = fixture();
  assert.equal((await source.currentJob(tx, job))?.authorityRevision, grant);
  assert.deepEqual(await source.dueJob!(tx, job), {jobId: job, tenantId: frame.tenantId,
    outboxId: frame.outboxId, occurrenceId: frame.occurrenceId, revision: 1, clockId: frame.clockId,
    dueAt: frame.dueAt, expiresAt: frame.expiresAt});
  state.rows = [];
  assert.equal(await source.dueJob!(tx, job), null);
  assert.equal(await source.currentJob(tx, job), null);
  assert.equal(state.reads, 4);
});

test("foreign job, wrong returned attempt, duplicate rows and non-due sources cannot resolve a timer", async () => {
  const {tx, state, source} = fixture();
  assert.equal(await source.currentJob(tx, grant), null);
  assert.equal(await storedCalendarOriginSources(job, grant, "") .currentJob(tx, job), null);
  assert.equal(state.reads, 0);
  state.rows[0]!.origin.authorityRevision = job;
  assert.equal(await source.dueJob!(tx, job), null);
  state.rows = [{origin: frame}, {origin: frame}];
  assert.equal(await source.currentJob(tx, job), null);
  state.rows = [{origin: {...frame, topic:"calendar.event_cancel"}}];
  assert.equal(await source.dueJob!(tx, job), null);
});
