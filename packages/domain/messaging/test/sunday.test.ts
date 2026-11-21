// SQL-adapter doubles: these tests exercise actual scheduler/dispatcher code, NOT PostgreSQL/RLS.
import assert from "node:assert/strict";
import test from "node:test";
import type { Tx } from "@seats/db";
import type { AuthorizedContext } from "@seats/shared";
import { buildLadder } from "../../../sms/src/ladder.ts";
import { decideIntent as decideIntentSql, type IntentInput, type MessageRevisionSource } from "../src/outbound.ts";
import { materializeSunday, sundayDisposition, tickSunday, type SundaySnapshot, type SundaySource, type SundayActionPort } from "../src/sunday.ts";
import type { RecipientSource } from "../src/support.ts";
// Source controls explicitly inject their SQL recorder policy; never a production fallback.
const decideIntent = (tx: Tx, auth: AuthorizedContext, id: string, now: Date, recipients: RecipientSource,
  owner?: string, revisions?: MessageRevisionSource, clock?: { now(): Date }) => decideIntentSql(tx,auth,id,now,{
    async stopAll(tx, auth) { const rows=await tx.query<{stop_all:boolean}>("SELECT stop_all FROM ward_messaging_policy WHERE tenant_id=$1::uuid",[auth.tenantId]); return rows[0]?.stop_all !== false; },
    contactToken: (tenant,phone)=>`${tenant}:${phone}`,
  },recipients,owner,revisions,clock);

const who: AuthorizedContext = { tenantId: "tenant-a", actorId: "worker-a", capabilities: ["messaging_worker"] };
const sunday: SundaySnapshot = {
  tenantId: who.tenantId, occurrenceId: "sunday-a", revision: 3, cancelled: false, published: false, recapUseful: true,
  meeting: { year: 2026, month: 10, day: 11, hour: 11, minute: 0, timeZone: "America/New_York" },
};
const source = (snapshot = sunday): SundaySource => ({ async lockCurrent() { return snapshot; } });
const clock = (instant: string) => ({ now: () => new Date(instant) });

/** Deliberately small SQL protocol double, not a database engine or transaction oracle. */
function fixture(rows: { occurrence_revision: number; action_key: string }[] = []) {
  const calls: { sql: string; params: readonly unknown[] }[] = [];
  let complete = false;
  const intents = new Map<string, string>();
  const tx: Tx = { async query<T extends Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
    calls.push({ sql, params });
    let result: Record<string, unknown>[] = [];
    if (sql.includes("SELECT occurrence_revision")) result = complete ? [] : rows;
    if (sql.includes("INSERT INTO messaging_sunday_action")) result = [{ action_key: params[3] }];
    if (sql.includes("UPDATE messaging_sunday_action SET state = $5")) complete = true;
    if (sql.includes("INSERT INTO message_intent")) {
      const key = String(params[2]);
      if (!intents.has(key)) { intents.set(key, String(params[1])); result = [{ intent_id: params[1] }]; }
    }
    if (sql.includes("SELECT intent_id::text FROM message_intent")) result = [{ intent_id: intents.get(String(params[1])) }];
    return result as T[];
  } };
  return { tx, calls, intents };
}

const notice = (): IntentInput => ({
  logicalKey: "caller-key-is-replaced", purpose: "rider_ask", deliveryClass: "routine", recipientPersonId: "person-a",
  templateId: "rider_ask", params: { sunday: "Sunday October 11" }, occurrenceId: sunday.occurrenceId,
  subjectRevision: 3, revisionPins: { occurrence: 3, plan: 0, contact: 2 },
  dueAt: new Date("2026-10-10T13:00:00Z"), expiresAt: new Date("2026-10-10T20:00:00Z"),
});
const ready: SundayActionPort = { async prepare() { return { kind: "ready", intents: [notice()] }; } };

test("Saturday includes separate rider ask at 09:00 and DST weekends retain Eastern clocks", () => {
  for (const [month, day, fridayUtc, riderUtc] of [[3, 8, "2026-03-06T23:00:00.000Z", "2026-03-07T14:00:00.000Z"], [11, 1, "2026-10-30T22:00:00.000Z", "2026-10-31T13:00:00.000Z"]] as const) {
    const ladder = buildLadder({ ...sunday.meeting, month, day });
    assert.equal(ladder.actions.find((a) => a.key === "friday_driver_ask")?.dueAt, fridayUtc);
    assert.equal(ladder.actions.find((a) => a.key === "saturday_rider_ask")?.dueAt, riderUtc);
    assert.equal(ladder.actions.filter((a) => a.key === "saturday_rider_ask").length, 1);
  }
});

test("catch-up expires confirmation at exact Saturday close and publication at T-150", () => {
  const ladder = buildLadder(sunday.meeting);
  for (const key of ["friday_driver_ask", "saturday_driver_reminder", "saturday_rider_ask", "saturday_chase", "saturday_rider_reminder"]) {
    assert.equal(sundayDisposition(key, sunday, ladder, new Date(ladder.boundaries.ordinaryClosesAt)), "superseded");
    assert.equal(sundayDisposition(key, sunday, ladder, new Date(Date.parse(ladder.boundaries.ordinaryClosesAt) - 1)), "ready");
  }
  assert.equal(sundayDisposition("saturday_publish", sunday, ladder, new Date(ladder.boundaries.fullSolveClosesAt)), "expired");
  assert.equal(sundayDisposition("sunday_recap", { ...sunday, recapUseful: false }, ladder, new Date(ladder.boundaries.quietReleaseAt)), "expired");
});

test("retry tick writes one stable intent then marks action complete; actual SQL claims remain unproved", async () => {
  const f = fixture([{ occurrence_revision: 3, action_key: "saturday_rider_ask" }]);
  const first = await tickSunday(f.tx, who, sunday.occurrenceId, source(), ready, clock("2026-10-10T13:00:00Z"));
  assert.equal(first[0]?.outcome, "completed");
  assert.equal(f.intents.size, 1);
  assert.equal([...f.intents.keys()][0], "sunday:sunday-a:3:saturday_rider_ask:person-a:rider_ask");
  assert.equal(f.calls.find((c) => c.sql.includes("INSERT INTO message_intent"))?.params[14], JSON.stringify(notice().revisionPins));
  assert.deepEqual(await tickSunday(f.tx, who, sunday.occurrenceId, source(), ready, clock("2026-10-10T13:01:00Z")), []);
  assert.match(f.calls[0]!.sql, /FOR UPDATE SKIP LOCKED/);
});

test("absent publication dependency stays pending and never creates message or completion", async () => {
  const f = fixture([{ occurrence_revision: 3, action_key: "saturday_publish" }]);
  const actions: SundayActionPort = { async prepare() { return { kind: "dependency_pending" }; } };
  assert.equal((await tickSunday(f.tx, who, sunday.occurrenceId, source(), actions, clock("2026-10-10T22:00:00Z")))[0]?.outcome, "dependency_pending");
  assert.equal(f.intents.size, 0);
  assert.equal(f.calls.some((c) => c.sql.includes("SET state = $5")), false);
});

test("cancelled occurrence and old revision suppress without invoking domain producer", async () => {
  for (const snapshot of [sunday, { ...sunday, cancelled: true }]) {
    const f = fixture([{ occurrence_revision: snapshot.cancelled ? 3 : 2, action_key: "saturday_rider_ask" }]);
    const actions: SundayActionPort = { async prepare() { throw new Error("must not prepare stale work"); } };
    assert.equal((await tickSunday(f.tx, who, sunday.occurrenceId, source(snapshot), actions, clock("2026-10-10T13:00:00Z")))[0]?.outcome, "superseded");
    assert.equal(f.intents.size, 0);
  }
});

test("source is tenant/occurrence bound and worker permission precedes source reads", async () => {
  const f = fixture();
  const forbiddenSource: SundaySource = { async lockCurrent() { throw new Error("must not read"); } };
  await assert.rejects(() => materializeSunday(f.tx, { ...who, capabilities: [] }, sunday.occurrenceId, forbiddenSource, clock("2026-10-10T13:00:00Z")), /worker capability/);
  for (const changed of [{ ...sunday, tenantId: "other" }, { ...sunday, occurrenceId: "other" }]) {
    await assert.rejects(() => tickSunday(f.tx, who, sunday.occurrenceId, source(changed), ready, clock("2026-10-10T13:00:00Z")), /unavailable/);
  }
  assert.equal(f.calls.length, 0);
});

test("lock wait crossing close uses the post-lock clock; failing enqueue never marks completion", async () => {
  const f = fixture([{ occurrence_revision: 3, action_key: "saturday_rider_ask" }]);
  let at = "2026-10-10T19:59:59Z";
  const locked: SundaySource = { async lockCurrent() { at = "2026-10-10T20:00:00Z"; return sunday; } };
  assert.equal((await tickSunday(f.tx, who, sunday.occurrenceId, locked, ready, { now: () => new Date(at) }))[0]?.outcome, "superseded");
  const broken = fixture([{ occurrence_revision: 3, action_key: "saturday_rider_ask" }]);
  const bad: SundayActionPort = { async prepare() { return { kind: "ready", intents: [{ ...notice(), revisionPins: { occurrence: 2, plan: 0, contact: 2 } }] }; } };
  await assert.rejects(() => tickSunday(broken.tx, who, sunday.occurrenceId, source(), bad, clock("2026-10-10T13:00:00Z")), /locked occurrence revision/);
  assert.equal(broken.calls.some((c) => c.sql.includes("SET state = $5")), false);
});

test("materialization persists all ladder keys with local rule and supersedes old revision first", async () => {
  const f = fixture();
  assert.equal(await materializeSunday(f.tx, who, sunday.occurrenceId, source(), clock("2026-10-09T12:00:00Z")), 16);
  assert.match(f.calls[0]!.sql, /occurrence_revision <> \$3/);
  const asks = f.calls.filter((c) => c.sql.includes("INSERT INTO messaging_sunday_action"));
  assert.equal(asks.length, 16);
  assert.equal(asks.find((c) => c.params[3] === "saturday_rider_ask")?.params[5], "2026-10-10 09:00");
});

const recipients: RecipientSource = {
  async forPerson() { return { personId: "person-a", phone: "+15555550133", status: "receiving", locale: "en", companionshipRouted: false, contactRevision: 2 }; },
  async byPhone() { return []; },
};
const recipient = () => recipients.forPerson(fixture().tx, who.tenantId, "person-a");
const revisions: MessageRevisionSource = { async current() { return { occurrence: 3, plan: 1, contact: 2, active: true }; } };

function dispatchFixture(overrides: Record<string, unknown> = {}, stopAll = false, suppressed = false, claimAllowed = true) {
  const updates: string[] = [];
  const calls: string[] = [];
  const tx: Tx = { async query<T extends Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
    calls.push(sql);
    let rows: Record<string, unknown>[] = [];
    if (sql.includes("FOR UPDATE SKIP LOCKED")) rows = [{ intent_id: "intent-a", occurrence_id: "sunday-a", supersede_key: null, recipient_person_id: "person-a", delivery_class: "routine", template_id: "rider_ask", template_version: 1, params: { sunday: "Sunday" }, subject_revision: 1, expires_at: new Date("2026-10-11T15:00:00Z"), state: "pending", revision_pins: { occurrence: 3, plan: 1, contact: 2 }, ...overrides }];
    else if (sql.includes("SET state = 'submitting'") && sql.includes("RETURNING intent_id")) rows = claimAllowed ? [{ intent_id: "intent-a" }] : [];
    else if (sql.includes("ward_messaging_policy")) rows = [{ stop_all: stopAll }];
    else if (sql.includes("text_suppression")) rows = suppressed ? [{ present: 1 }] : [];
    else if (sql.includes("SELECT timezone")) rows = [{ timezone: "America/New_York" }];
    if (sql.includes("UPDATE message_intent SET state = $3")) updates.push(String(params[2]));
    return rows as T[];
  } };
  return { tx, updates, calls };
}

test("dispatch rechecks pinned contact/plan/occurrence, including missing adapter and cancellation", async () => {
  const states = [null, { occurrence: 4, plan: 1, contact: 2, active: true }, { occurrence: 3, plan: 2, contact: 2, active: true }, { occurrence: 3, plan: 1, contact: 3, active: true }, { occurrence: 3, plan: 1, contact: 2, active: false }];
  for (const state of states) {
    const f = dispatchFixture();
    assert.equal((await decideIntent(f.tx, who, "intent-a", new Date("2026-10-11T12:00:00Z"), recipients, "test", { async current() { return state; } }))?.outcome, "superseded");
    assert.deepEqual(f.updates, ["superseded"]);
  }
  const absent = dispatchFixture();
  assert.equal((await decideIntent(absent.tx, who, "intent-a", new Date("2026-10-11T12:00:00Z"), recipients))?.outcome, "superseded");
});

test("current dispatch gates stop-all cancellation, STOP, no consent, assisted subject and quiet opening", async () => {
  const now = new Date("2026-10-11T11:00:00Z"); // 07:00 Eastern
  for (const [f, recipientSource, outcome] of [
    [dispatchFixture({ delivery_class: "cancellation", expires_at: null }, true), recipients, "suppressed_stop_all"],
    [dispatchFixture({}, false, true), recipients, "suppressed_opt_out"],
    [dispatchFixture(), { ...recipients, async forPerson() { return { ...(await recipient()), status: "consent absent" as const }; } }, "suppressed_no_consent"],
    [dispatchFixture(), { ...recipients, async forPerson() { return { ...(await recipient()), companionshipRouted: true }; } }, "companionship_routed"],
    [dispatchFixture(), recipients, "held_quiet"],
  ] as const) {
    assert.equal((await decideIntent(f.tx, who, "intent-a", now, recipientSource, "test", revisions))?.outcome, outcome);
  }
  const opening = dispatchFixture();
  assert.equal((await decideIntent(opening.tx, who, "intent-a", new Date("2026-10-11T11:30:00Z"), recipients, "test", revisions))?.outcome, "claimed");
  const expired = dispatchFixture({ expires_at: new Date("2026-10-11T11:30:00Z") });
  assert.equal((await decideIntent(expired.tx, who, "intent-a", new Date("2026-10-11T11:30:00Z"), recipients, "test", revisions))?.outcome, "expired_undelivered");
});

test("recipient and template revisions cannot drift from current-facts pins", async () => {
  for (const changed of [{ ...(await recipient()), contactRevision: 9 }, { ...(await recipient()), personId: "other-person" }]) {
    const f = dispatchFixture();
    assert.equal((await decideIntent(f.tx, who, "intent-a", new Date("2026-10-11T12:00:00Z"), { ...recipients, async forPerson() { return changed; } }, "test", revisions))?.outcome, "superseded");
  }
  const template = dispatchFixture({ template_version: 9 });
  assert.equal((await decideIntent(template.tx, who, "intent-a", new Date("2026-10-11T12:00:00Z"), recipients, "test", revisions))?.outcome, "suppressed_language");
});

test("current-facts lock crossing expiry cannot submit using stale pre-lock time", async () => {
  const f = dispatchFixture({ expires_at: new Date("2026-10-11T12:00:01Z") });
  let instant = "2026-10-11T12:00:00Z";
  const waits: MessageRevisionSource = { async current(...args) { instant = "2026-10-11T12:00:01Z"; return revisions.current(...args); } };
  assert.equal((await decideIntent(f.tx, who, "intent-a", new Date(instant), recipients, "test", waits, { now: () => new Date(instant) }))?.outcome, "expired_undelivered");
});

test("persisted offset labels match actual Eastern instants, including previous-day special meetings", () => {
  const ordinary = buildLadder(sunday.meeting);
  assert.equal(ordinary.actions.find((a) => a.key === "full_solve_closes")?.local, "2026-10-11 08:30");
  const early = buildLadder({ ...sunday.meeting, hour: 1 });
  assert.equal(early.actions.find((a) => a.key === "full_solve_closes")?.local, "2026-10-10 22:30");
});

test("current cancellation uses its purpose-aware revision source and still bypasses quiet hours", async () => {
  const f = dispatchFixture({ delivery_class: "cancellation", purpose: "cancelled_occurrence", expires_at: null, template_id: "cancellation" });
  let checked = false;
  const cancellation: MessageRevisionSource = { async current(tx, auth, occurrenceId, personId, purpose, deliveryClass) {
    assert.equal(auth.tenantId, who.tenantId);
    assert.equal(occurrenceId, sunday.occurrenceId);
    assert.equal(personId, "person-a");
    assert.equal(purpose, "cancelled_occurrence");
    assert.equal(deliveryClass, "cancellation");
    checked = true;
    return revisions.current(tx, auth, occurrenceId, personId, purpose, deliveryClass);
  } };
  assert.equal((await decideIntent(f.tx, who, "intent-a", new Date("2026-10-11T11:00:00Z"), recipients, "test", cancellation))?.outcome, "claimed");
  assert.equal(checked, true);
});

test("missed publication never expires silently without actual leader escalation", async () => {
  const now = clock("2026-10-11T12:30:00Z"); // exact T-150
  for (const committed of [false, true]) {
    const f = fixture([{ occurrence_revision: 3, action_key: "saturday_publish" }]);
    const actions: SundayActionPort = {
      async prepare() { throw new Error("must not publish after cutoff"); },
      async escalateExpiredPublication() { return committed; },
    };
    const result = await tickSunday(f.tx, who, sunday.occurrenceId, source(), actions, now);
    assert.equal(result[0]?.outcome, committed ? "expired" : "dependency_pending");
    assert.equal(f.intents.size, 0);
    assert.equal(f.calls.some((c) => c.sql.includes("SET state = $5")), committed);
  }
});

test("publication consent/recipient-authority pins and locale are rechecked, not discarded", async () => {
  const pins = { occurrence: 3, plan: 1, contact: 2, consent: 4, recipientAuthority: 5 };
  for (const changed of [{ ...pins, consent: 3 }, { ...pins, recipientAuthority: 6 }]) {
    const f = dispatchFixture({ revision_pins: pins });
    assert.equal((await decideIntent(f.tx, who, "intent-a", new Date("2026-10-11T12:00:00Z"), recipients, "test", { async current() { return { ...changed, active: true }; } }))?.outcome, "superseded");
  }
  const locale = dispatchFixture({ pinned_locale: "es" });
  assert.equal((await decideIntent(locale.tx, who, "intent-a", new Date("2026-10-11T12:00:00Z"), recipients, "test", revisions))?.outcome, "superseded");
  const positive = dispatchFixture({ revision_pins: pins, pinned_locale: "en" });
  assert.equal((await decideIntent(positive.tx, who, "intent-a", new Date("2026-10-11T12:00:00Z"), recipients, "test", { async current() { return { ...pins, active: true }; } }))?.outcome, "claimed");
});

test("late recipient wait rechecks expiry and quiet hours with an unchanged no-wait positive", async () => {
  // what_bug_this_catches: R1 clock sampled before an awaited current recipient lookup.
  for (const mode of ["none", "expiry", "quiet"] as const) {
    const initial = mode === "quiet" ? "2026-10-11T00:59:59Z" : "2026-10-11T12:00:00Z";
    const after = mode === "quiet" ? "2026-10-11T01:00:00Z" : "2026-10-11T12:00:01Z";
    let time = initial;
    const f = dispatchFixture({ expires_at: new Date(mode === "quiet" ? "2026-10-12T12:00:00Z" : after) });
    const waits: RecipientSource = { ...recipients, async forPerson(...args) {
      if (mode !== "none") time = after;
      return recipients.forPerson(...args);
    } };
    const result = await decideIntent(f.tx, who, "intent-a", new Date(initial), waits, "test", revisions, { now: () => new Date(time) });
    assert.equal(result?.outcome, mode === "none" ? "claimed" : mode === "expiry" ? "expired_undelivered" : "held_quiet");
    assert.equal(f.calls.some(sql => sql.includes("INSERT INTO delivery_attempt")), mode === "none");
  }
});

test("waits in suppression or timezone reads also refresh final expiry, and invalid clocks cannot claim", async () => {
  // what_bug_this_catches: moving the clock sample after recipient but leaving later SQL waits open.
  for (const delayAt of ["text_suppression", "SELECT timezone"]) {
    const f = dispatchFixture({ expires_at: new Date("2026-10-11T12:00:01Z") });
    let time = "2026-10-11T12:00:00Z";
    const tx: Tx = { async query<T extends Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]> {
      const rows = await f.tx.query<T>(sql, params);
      if (sql.includes(delayAt)) time = "2026-10-11T12:00:01Z";
      return rows;
    } };
    assert.equal((await decideIntent(tx, who, "intent-a", new Date(time), recipients, "test", revisions, { now: () => new Date(time) }))?.outcome, "expired_undelivered");
    assert.equal(f.calls.some(sql => sql.includes("INSERT INTO delivery_attempt")), false);
  }
  const invalid = dispatchFixture();
  let samples = 0;
  await assert.rejects(() => decideIntent(invalid.tx, who, "intent-a", new Date("2026-10-11T12:00:00Z"), recipients, "test", revisions,
    { now: () => ++samples > 1 ? new Date(Number.NaN) : new Date("2026-10-11T12:00:00Z") }), /Invalid time value/);
  assert.equal(invalid.calls.some(sql => sql.includes("INSERT INTO delivery_attempt")), false);
});

test("failed atomic claim creates no attempt; SQL guard contract keeps DB-clock deadline/state/quiet/stop-all", async () => {
  // Recorder observation only: the actual PostgreSQL predicates/race remain NOTRUN.
  const f = dispatchFixture({}, false, false, false);
  assert.equal(await decideIntent(f.tx, who, "intent-a", new Date("2026-10-11T12:00:00Z"), recipients, "test", revisions), null);
  assert.equal(f.calls.some(sql => sql.includes("INSERT INTO delivery_attempt")), false);
  const claim = f.calls.find(sql => sql.includes("SET state = 'submitting'"))!;
  assert.match(claim, /state IN \('pending', 'held_quiet'\)/);
  assert.match(claim, /expires_at > clock_timestamp\(\)/);
  assert.match(claim, /time '07:30'/); assert.match(claim, /time '21:00'/);
  assert.match(claim, /w.stop_all = false/);
});
