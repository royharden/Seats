import assert from "node:assert/strict";
import test from "node:test";
import type { Tx } from "@seats/db";
import { readCoordinatedOccurrence } from "./coordinated-occurrence.ts";
import { readOccurrence, lockOccurrence } from "./store.ts";

const tenant = "10000000-0000-4000-8000-000000000001";
const occurrenceId = "10000000-0000-4000-8000-000000000002";
const occurrence = () => ({ occurrence_id: occurrenceId, series_id: "10000000-0000-4000-8000-000000000003",
  local_date: "2026-10-18", start_local: "10:00", venue: "Synthetic meeting place", status: "scheduled",
  revision: 2, input_version: 3, progress_version: 0, fresh_answers_from: null, timezone: "America/New_York" });
function fixture() {
  const state = { calls: [] as string[], kind: "sunday", duplicateKind: false, hook: undefined as undefined | ((sql: string) => void) };
  // Scripted SQL transport only. No member/session/role grant is minted here.
  const tx: Tx = { async query<T extends Record<string, unknown>>(sql: string) {
    state.calls.push(sql); state.hook?.(sql);
    const rows = sql.includes("AS kind") ? (state.duplicateKind ? [{ kind: state.kind }, { kind: state.kind }] : [{ kind: state.kind }]) : [occurrence()];
    return rows as unknown as T[];
  } };
  return { tx, state };
}

test("calendar reads retain the original Sunday data and requested row lock", async () => {
  const f = fixture();
  assert.equal((await readCoordinatedOccurrence(f.tx, tenant, occurrenceId))?.kind, "sunday");
  assert.equal((await readCoordinatedOccurrence(f.tx, tenant, occurrenceId, true))?.kind, "sunday");
  assert.ok(f.state.calls.some(sql => sql.includes("FOR UPDATE OF o")));
  f.state.kind = "unknown";
  assert.equal(await readCoordinatedOccurrence(f.tx, tenant, occurrenceId), null);
});

for (const phase of ["occurrence", "kind"] as const) test(`calendar withholds data after query substitution during ${phase} await`, async () => {
  // what_bug_this_catches: a second calendar query using a substituted original
  // Tx method, while the initial row still looks like a valid current Sunday.
  const f = fixture(); let replacementCalls = 0;
  const replacement: Tx["query"] = async <T extends Record<string, unknown>>() => {
    replacementCalls++; return [{ kind: "sunday" }] as unknown as T[];
  };
  f.state.hook = sql => { if ((phase === "kind") === sql.includes("AS kind")) f.tx.query = replacement; };
  assert.equal(await readCoordinatedOccurrence(f.tx, tenant, occurrenceId), null);
  assert.equal(replacementCalls, 0);
});

for (const read of [readOccurrence, lockOccurrence]) test(`base ${read.name} rejects query replacement across its own await`, async () => {
  // what_bug_this_catches: direct store consumers receiving a row after the
  // captured SQL method was replaced, even without the coordinated wrapper.
  const f = fixture();
  f.state.hook = () => { f.tx.query = async () => []; };
  assert.equal(await read(f.tx, tenant, occurrenceId), null);
});

test("calendar query accessor and Proxy traps never execute as source authority", async () => {
  // what_bug_this_catches: reading a caller-installed query getter/Proxy while
  // validating original transaction method custody.
  const f = fixture(); let traps = 0;
  Object.defineProperty(f.tx, "query", { get() { traps++; return async () => [occurrence()]; } });
  assert.equal(await readCoordinatedOccurrence(f.tx, tenant, occurrenceId), null);
  assert.equal(traps, 0);
  const proxy = new Proxy(fixture().tx, { get(target, key, receiver) { traps++; return Reflect.get(target, key, receiver); } });
  assert.equal(await readCoordinatedOccurrence(proxy, tenant, occurrenceId), null);
  assert.equal(traps, 0);
});

test("ambiguous occurrence kind never selects a Sunday fallback", async () => {
  // what_bug_this_catches: multiple returned source rows silently choosing the
  // first kind and admitting a mixed/corrupt calendar projection.
  const f = fixture(); f.state.duplicateKind = true;
  assert.equal(await readCoordinatedOccurrence(f.tx, tenant, occurrenceId), null);
});

for (const substitute of [false, true]) test(`one-off metadata retains original query through its final await: substituted=${substitute}`, async () => {
  // what_bug_this_catches: a valid one-off metadata row releasing its calendar
  // projection after query custody is lost in the final awaited event read.
  const deadlines = { requestOpensAt: "2026-10-14T23:30:00.000Z", confirmationClosesAt: "2026-10-15T18:00:00.000Z",
    publishAt: "2026-10-15T19:00:00.000Z", requestClosesAt: "2026-10-15T20:00:00.000Z" };
  const calls: string[] = [];
  const tx: Tx = { async query<T extends Record<string, unknown>>(sql: string) {
    calls.push(sql);
    if (sql.includes("AS kind")) return [{ kind: "one_off" }] as unknown as T[];
    if (sql.includes("JOIN one_off_event e")) {
      if (substitute) tx.query = async () => [];
      return [{ ...occurrence(), draft: { timezone: "America/New_York", deadlines }, preview_digest: "fixture" }] as unknown as T[];
    }
    return [occurrence()] as unknown as T[];
  } };
  const result = await readCoordinatedOccurrence(tx, tenant, occurrenceId);
  assert.equal(calls.length, 3);
  if (substitute) assert.equal(result, null);
  else {
    assert.equal(result?.kind, "one_off");
    assert.deepEqual(result?.eventDeadlines, deadlines);
  }
});

function getterFixture() {
  const deadlines = { requestOpensAt: "2026-10-14T23:30:00.000Z", confirmationClosesAt: "2026-10-15T18:00:00.000Z",
    publishAt: "2026-10-15T19:00:00.000Z", requestClosesAt: "2026-10-15T20:00:00.000Z" };
  const draft = { timezone: "America/New_York", deadlines };
  const baseRow = occurrence();
  const kindRow = { kind: "one_off" };
  const eventRow = { ...occurrence(), draft, preview_digest: "fixture" };
  const state = { replacementCalls: 0, traps: 0, calls: [] as string[],
    rows: { base: [baseRow], kind: [kindRow], event: [eventRow] } as Record<"base" | "kind" | "event", unknown> };
  const tx: Tx = { async query<T extends Record<string, unknown>>(sql: string) {
    assert.equal(this, tx, "the captured method keeps its original transaction receiver");
    state.calls.push(sql);
    return state.rows[sql.includes("AS kind") ? "kind" : sql.includes("JOIN one_off_event e") ? "event" : "base"] as T[];
  } };
  const replace = () => { state.traps++; tx.query = async () => { state.replacementCalls++; return []; }; };
  return { tx, state, baseRow, kindRow, eventRow, draft, deadlines, replace };
}

for (const read of [readOccurrence, lockOccurrence]) test(`calendar002: ${read.name} refuses the F2 final row getter`, async () => {
  // what_bug_this_catches: the original return guard preceded toRecord's timezone read.
  const f = getterFixture();
  Object.defineProperty(f.baseRow, "timezone", { get() { f.replace(); return "America/New_York"; } });
  assert.equal(await read(f.tx, tenant, occurrenceId), null);
  assert.equal(f.state.traps, 0);
  assert.equal(f.state.replacementCalls, 0);
});

for (const kind of ["sunday", "one_off"]) test(`calendar002: F1 ${kind} getter cannot release data or invoke a replacement query`, async () => {
  // what_bug_this_catches: kind access after custody validation previously invoked substituted metadata SQL.
  const f = getterFixture();
  Object.defineProperty(f.kindRow, "kind", { get() { f.replace(); return kind; } });
  assert.equal(await readCoordinatedOccurrence(f.tx, tenant, occurrenceId), null);
  assert.equal(f.state.replacementCalls, 0);
  assert.equal(f.state.traps, 0);
  assert.equal(f.state.calls.length, 2);
});

test("calendar002: F2 final one-off draft getter cannot release data after replacement", async () => {
  // what_bug_this_catches: final event.draft.timezone was evaluated after the last method guard.
  const f = getterFixture();
  Object.defineProperty(f.draft, "timezone", { get() { f.replace(); return "America/New_York"; } });
  assert.equal(await readCoordinatedOccurrence(f.tx, tenant, occurrenceId), null);
  assert.equal(f.state.traps, 0);
  assert.equal(f.state.replacementCalls, 0);
});

for (const phase of ["base", "kind", "event"] as const) {
  for (const shape of ["array getter", "array proxy", "row proxy"] as const) test(`calendar002: rejects ${phase} ${shape} before executing its trap`, async () => {
    // what_bug_this_catches: an array slot or row Proxy can reenter while an apparently checked result is consumed.
    const f = getterFixture();
    const rows = f.state.rows[phase] as object[];
    if (shape === "array getter") Object.defineProperty(rows, "0", { get() { f.replace(); return {}; } });
    // Promise resolution necessarily probes `then` before any calendar reader sees the array.
    // Keep that probe inert; all reader-side property access would still replace the query.
    if (shape === "array proxy") f.state.rows[phase] = new Proxy(rows, { get(target, key, receiver) { if (key !== "then") f.replace(); return Reflect.get(target, key, receiver); } });
    if (shape === "row proxy") rows[0] = new Proxy(rows[0]!, { get(target, key, receiver) { f.replace(); return Reflect.get(target, key, receiver); } });
    assert.equal(await readCoordinatedOccurrence(f.tx, tenant, occurrenceId), null);
    assert.equal(f.state.traps, 0);
    assert.equal(f.state.replacementCalls, 0);
  });
}

for (const shape of ["deadlines getter", "deadline field getter", "deadlines proxy"] as const) test(`calendar002: refuses nested ${shape} without leaking executable metadata`, async () => {
  // what_bug_this_catches: retaining draft.deadlines by reference defers a malicious getter until a trusted downstream consumer.
  const f = getterFixture();
  if (shape === "deadlines getter") Object.defineProperty(f.draft, "deadlines", { get() { f.replace(); return f.deadlines; } });
  if (shape === "deadline field getter") Object.defineProperty(f.deadlines, "publishAt", { get() { f.replace(); return "2026-10-15T19:00:00.000Z"; } });
  if (shape === "deadlines proxy") f.draft.deadlines = new Proxy(f.deadlines, { get(target, key, receiver) { f.replace(); return Reflect.get(target, key, receiver); } });
  assert.equal(await readCoordinatedOccurrence(f.tx, tenant, occurrenceId), null);
  assert.equal(f.state.traps, 0);
  assert.equal(f.state.replacementCalls, 0);
});

test("calendar002: refuses executable fresh-answer date coercion", async () => {
  // what_bug_this_catches: Date conversion must not call source-controlled Symbol.toPrimitive after a custody check.
  const f = getterFixture();
  Object.defineProperty(f.baseRow, "fresh_answers_from", { value: { [Symbol.toPrimitive]() { f.replace(); return "2026-10-15T19:00:00.000Z"; } } });
  assert.equal(await readOccurrence(f.tx, tenant, occurrenceId), null);
  assert.equal(f.state.traps, 0);
});

test("calendar002: valid one-off projection owns its nested metadata and Date", async () => {
  // what_bug_this_catches: snapshots must retain real data and sever later source mutation, including Date internal state.
  const f = getterFixture(); const date = new Date("2026-10-15T19:00:00.000Z");
  Object.defineProperty(f.baseRow, "fresh_answers_from", { value: date });
  const result = await readCoordinatedOccurrence(f.tx, tenant, occurrenceId, true);
  assert.equal(result?.kind, "one_off");
  assert.equal(result?.timeZone, "America/New_York");
  assert.equal(result?.freshAnswersFrom?.toISOString(), "2026-10-15T19:00:00.000Z");
  assert.deepEqual(result?.eventDeadlines, f.deadlines);
  assert.notEqual(result?.eventDeadlines, f.deadlines);
  date.setUTCFullYear(2000); f.deadlines.publishAt = "2000-01-01T00:00:00.000Z";
  assert.equal(result?.freshAnswersFrom?.toISOString(), "2026-10-15T19:00:00.000Z");
  assert.equal(result?.eventDeadlines?.publishAt, "2026-10-15T19:00:00.000Z");
  assert.ok(f.state.calls[0]?.includes("FOR UPDATE OF o"));
  assert.equal(f.state.calls.length, 3);
});

for (const field of ["revision", "input_version"] as const) test(`calendar002: retains one-off ${field} mismatch refusal`, async () => {
  // what_bug_this_catches: owned snapshots must not weaken base-versus-event version reconciliation.
  const f = getterFixture(); f.eventRow[field]++;
  assert.equal(await readCoordinatedOccurrence(f.tx, tenant, occurrenceId), null);
  assert.equal(f.state.calls.length, 3);
});
