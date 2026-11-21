import assert from "node:assert/strict";
import { test } from "node:test";
import { acceptInsertion, acceptanceDigest, insertionVersion, type AcceptInsertionInput, type AcceptanceReceipt,
  type AcceptanceSource, type AcceptanceStore, type AcceptanceTransaction, type ActionablePrompt,
  type CurrentSender } from "./acceptance.ts";
import { intakeNewRequest, type InsertionState } from "./insertion.ts";

const before = "2026-10-11T10:14:59-04:00";
const cutoff = "2026-10-11T10:15:00-04:00";
const source: AcceptanceSource = { kind: "inbound-message", key: "verified-message-1" };
const input: AcceptInsertionInput = { commandId: "yes-1", offerId: "offer-daniel", promptId: "prompt-daniel",
  expectedOfferVersion: 3, expectedInputVersion: 7, expectedProgressVersion: 2 };

/** Fake serializable store: verifies orchestration/rollback, never SQL guarantees. */
function fixture() {
  let state: InsertionState = { now: "client-clock-is-not-used", lateClose: cutoff,
    inputVersion: 7, progressVersion: 2, progress: "known", departed: true, routeOrigin: "remaining",
    routeVerdict: "allow", announcedCommitmentsUnchanged: true,
    offers: ["daniel", "ruth"].map((driverId) => ({ offerId: `offer-${driverId}`, requestId: "ana-outbound",
      driverId, promptId: `prompt-${driverId}`, version: 3, status: "farm_out" as const,
      targetedAt: before, waitUntil: null })), commitments: [], receipts: {}, noticesPending: [] };
  let sender: CurrentSender | null = { tenantId: "riverside", actorId: "daniel",
    mayAcceptOwnInsertion: true, receiptAt: before };
  let prompts: ActionablePrompt[] = ["daniel", "ruth"].map((actorId) => ({ tenantId: "riverside", actorId,
    promptId: `prompt-${actorId}`, kind: "insertion", offerId: `offer-${actorId}`,
    offerVersion: 3, inputVersion: 7, progressVersion: 2 }));
  let receipts = new Map<string, AcceptanceReceipt>();
  let clocks = [before, before];
  const sourceSenders = new Map<string, CurrentSender>();
  let stageError: Error | null = null;
  let refusalError: Error | null = null;
  let onCommit: (() => void) | undefined;
  let onRollback: (() => void) | undefined;
  let tail: Promise<unknown> = Promise.resolve();
  const calls: string[] = [];
  const key = (tenant: string, actor: string, id: string) => JSON.stringify([tenant, actor, id]);
  const store: AcceptanceStore = { transaction<T>(work: (tx: AcceptanceTransaction) => Promise<T>): Promise<T> {
    const run = tail.then(async () => {
      const stagedReceipts = new Map(receipts);
      let stagedState = structuredClone(state);
      let clockIndex = 0;
      const tx: AcceptanceTransaction = {
        async lockCurrent(actualSource, offerId) {
          calls.push("lock-current");
          assert.ok(actualSource.key === source.key || sourceSenders.has(actualSource.key));
          assert.ok(offerId);
          const resolved = sourceSenders.get(actualSource.key) ?? sender;
          return { tenantId: "riverside", sender: resolved && { ...resolved },
            prompts: structuredClone(prompts), state: structuredClone(state) };
        },
        async readReceipt(tenant, actor, id) { calls.push("receipt"); return receipts.get(key(tenant, actor, id)) ?? null; },
        async wallClock() { calls.push("clock"); return clocks[Math.min(clockIndex++, clocks.length - 1)]!; },
        async stage(tenant, actor, next, id, receipt) {
          calls.push("stage"); stagedState = structuredClone(next);
          stagedReceipts.set(key(tenant, actor, id), structuredClone(receipt));
          if (stageError) throw stageError;
        },
        async writeRefusal(tenant, actor, id, receipt) {
          calls.push("write-refusal");
          stagedReceipts.set(key(tenant, actor, id), structuredClone(receipt));
          if (refusalError) throw refusalError;
        },
      };
      try {
        const result = await work(tx);
        state = stagedState; receipts = stagedReceipts; calls.push("commit"); onCommit?.(); return result;
      } catch (error) { calls.push("rollback"); onRollback?.(); throw error; }
    });
    tail = run.catch(() => undefined);
    return run;
  } };
  return { store, calls, state: () => state, receipts: () => receipts,
    changeState: (change: Partial<InsertionState>) => { state = { ...state, ...change }; },
    sender: (value: CurrentSender | null) => { sender = value; },
    sourceSender: (key: string, value: CurrentSender) => { sourceSenders.set(key, value); },
    failStage: (error: Error) => { stageError = error; },
    failRefusal: (error: Error) => { refusalError = error; },
    afterCommit: (hook: () => void) => { onCommit = hook; },
    afterRollback: (hook: () => void) => { onRollback = hook; },
    prompts: (value: ActionablePrompt[]) => { prompts = value; },
    clocks: (...values: string[]) => { clocks = values; } };
}

test("BL-027.A1 persisted sender and exact current prompt commit atomically", async () => {
  const f = fixture();
  // A body actor/digest/receipt cannot replace the resolved driver or clock.
  const spoofed = { ...input, actorId: "ruth", payloadDigest: "forged", receiptAt: cutoff };
  const result = await acceptInsertion(f.store, source, spoofed);
  assert.equal(result.code, "committed");
  assert.equal(f.state().commitments[0]?.driverId, "daniel");
  assert.equal(f.state().noticesPending.length, 1);
  assert.deepEqual(f.calls, ["lock-current", "receipt", "clock", "stage", "clock", "commit"]);
  assert.notEqual([...f.receipts().values()][0]?.digest, "forged");
});

test("multiple actionable YES contexts require neutral disambiguation; addressed YES selects exactly one", async () => {
  const f = fixture();
  f.prompts([
    { tenantId: "riverside", actorId: "daniel", promptId: "prompt-daniel", kind: "insertion",
      offerId: input.offerId, offerVersion: 3, inputVersion: 7, progressVersion: 2 },
    { tenantId: "riverside", actorId: "daniel", promptId: "weekly", kind: "other-yes",
      offerId: null, offerVersion: 0, inputVersion: 7, progressVersion: 2 },
  ]);
  const { promptId: _, ...bare } = input;
  assert.deepEqual(await acceptInsertion(f.store, source, bare), { commandId: input.commandId,
    code: "needs_disambiguation", requestId: null, visible: { driverText: "choose offer" } });
  assert.deepEqual(f.state().commitments, []);
  assert.equal(f.receipts().size, 1);
  assert.equal((await acceptInsertion(f.store, source, { ...input, commandId: "addressed-intent" })).code, "committed");
});

test("bare YES can bind the sole current insertion context", async () => {
  const f = fixture(); const { promptId: _, ...bare } = input;
  assert.equal((await acceptInsertion(f.store, source, bare)).code, "committed");
});

test("wrong sender, unknown or revoked source and foreign offer never disclose the request", async () => {
  for (const sender of [null, { tenantId: "riverside", actorId: "leader", mayAcceptOwnInsertion: false, receiptAt: before },
    { tenantId: "other", actorId: "foreign", mayAcceptOwnInsertion: true, receiptAt: before },
    { tenantId: "other", actorId: "daniel", mayAcceptOwnInsertion: true, receiptAt: before }]) {
    const f = fixture(); f.sender(sender);
    const result = await acceptInsertion(f.store, source, input);
    assert.equal(result.requestId, null); assert.deepEqual(result.visible, { driverText: "offer changed" });
    assert.equal(f.receipts().size, 0); assert.deepEqual(f.state().noticesPending, []);
  }
  const f = fixture();
  const result = await acceptInsertion(f.store, source, { ...input, offerId: "offer-ruth" });
  assert.equal(result.code, "offer_no_longer_available"); assert.equal(result.requestId, null);
});

test("unrelated, foreign-tenant and duplicate exact prompts fail closed", async () => {
  for (const tenantId of ["other", "riverside"]) {
    const f = fixture();
    const prompt: ActionablePrompt = { tenantId, actorId: "daniel", promptId: "prompt-daniel",
      kind: "insertion", offerId: input.offerId, offerVersion: 3, inputVersion: 7, progressVersion: 2 };
    f.prompts(tenantId === "other" ? [prompt] : [prompt, prompt]);
    assert.equal((await acceptInsertion(f.store, source, input)).code, "offer_no_longer_available");
    assert.equal(f.receipts().size, 1);
  }
  const f = fixture();
  assert.equal((await acceptInsertion(f.store, source, { ...input, promptId: "weekly" })).code, "offer_no_longer_available");
});

test("a delayed retry of an ambiguous bare YES cannot become an acceptance after another prompt closes", async () => {
  const f = fixture();
  const addressed: ActionablePrompt = { tenantId: "riverside", actorId: "daniel", promptId: "prompt-daniel",
    kind: "insertion", offerId: input.offerId, offerVersion: 3, inputVersion: 7, progressVersion: 2 };
  f.prompts([addressed, { ...addressed, promptId: "weekly", kind: "other-yes", offerId: null }]);
  const { promptId: _, ...bare } = input;
  const original = await acceptInsertion(f.store, source, bare);
  assert.equal(original.code, "needs_disambiguation");
  f.prompts([addressed]);
  assert.deepEqual(await acceptInsertion(f.store, source, bare), original);
  assert.equal((await acceptInsertion(f.store, source, input)).code, "idempotency_conflict");
  assert.deepEqual(f.state().commitments, []); assert.deepEqual(f.state().noticesPending, []);
});

test("BL-027.A4 prompt versions must map to the actual expected offer/input/progress revisions", async () => {
  for (const field of ["expectedOfferVersion", "expectedInputVersion", "expectedProgressVersion"] as const) {
    const f = fixture();
    assert.equal((await acceptInsertion(f.store, source, { ...input, [field]: input[field] + 1 })).code, "version_conflict");
    assert.deepEqual(f.state().commitments, []);
  }
});

test("canonical digest changes with the addressed prompt, actor, tenant and each version", () => {
  const sender = { actorId: "daniel", tenantId: "riverside" };
  const digest = acceptanceDigest(sender, input);
  for (const field of ["promptId", "offerId"] as const) {
    assert.notEqual(acceptanceDigest(sender, { ...input, [field]: "other" }), digest);
  }
  for (const field of ["expectedOfferVersion", "expectedInputVersion", "expectedProgressVersion"] as const) {
    assert.notEqual(acceptanceDigest(sender, { ...input, [field]: input[field] + 1 }), digest);
  }
  assert.notEqual(acceptanceDigest({ ...sender, actorId: "ruth" }, input), digest);
  assert.notEqual(acceptanceDigest({ ...sender, tenantId: "other" }, input), digest);
});

test("exact replay preserves original outcome; changed prompt conflicts and revoked sender cannot replay", async () => {
  const f = fixture();
  const original = await acceptInsertion(f.store, source, input);
  assert.deepEqual(await acceptInsertion(f.store, source, input), original);
  assert.equal((await acceptInsertion(f.store, source, { ...input, promptId: "changed" })).code, "idempotency_conflict");
  f.sender(null);
  assert.equal((await acceptInsertion(f.store, source, input)).code, "forbidden");
  assert.equal(f.state().commitments.length, 1); assert.equal(f.state().noticesPending.length, 1);
});

test("BL-027.A3 serialized fake transactions commit one winner and one durable notice", async () => {
  const f = fixture();
  f.sourceSender("verified-ruth", { tenantId: "riverside", actorId: "ruth", mayAcceptOwnInsertion: true, receiptAt: before });
  const a = acceptInsertion(f.store, source, input);
  const b = acceptInsertion(f.store, { kind: "inbound-message", key: "verified-ruth" },
    { ...input, commandId: "ruth-yes", offerId: "offer-ruth", promptId: "prompt-ruth" });
  const [first, second] = await Promise.all([a, b]);
  assert.equal(first.code, "committed"); assert.equal(second.code, "already_covered");
  assert.deepEqual(second.visible, { driverText: "covered" });
  assert.equal(f.state().commitments.length, 1); assert.equal(f.state().noticesPending.length, 1);
});

test("canonical decimal producer revisions cannot silently round or normalize stale versions", () => {
  assert.equal(insertionVersion("7"), 7); assert.equal(insertionVersion("0"), 0);
  for (const value of ["07", "7.0", "+7", "-1", " 7", "", "9007199254740993", 7, null]) {
    assert.equal(insertionVersion(value), null);
  }
});

test("BL-027.A5 equality/invalid post-lock clocks cannot commit, regardless of earlier receipt", async () => {
  for (const now of [cutoff, "bad-clock"]) {
    const f = fixture(); f.clocks(now);
    assert.equal((await acceptInsertion(f.store, source, input)).code, now === cutoff ? "cutoff_closed" : "time_unverified");
    assert.deepEqual(f.state().commitments, []); assert.deepEqual(f.state().noticesPending, []);
  }
});

test("cutoff crossing or invalid clock after staging rolls back commitment, notice and success receipt", async () => {
  for (const now of [cutoff, "bad-clock"]) {
    const f = fixture(); f.clocks(before, now);
    const result = await acceptInsertion(f.store, source, input);
    assert.equal(result.code, now === cutoff ? "cutoff_closed" : "time_unverified");
    assert.deepEqual(f.state().commitments, []); assert.equal(f.receipts().size, 1);
    assert.deepEqual(f.state().noticesPending, []); assert.ok(f.calls.includes("rollback"));
    assert.ok(f.calls.includes("write-refusal"));
    f.changeState({ inputVersion: 8 });
    f.prompts([]);
    assert.deepEqual(await acceptInsertion(f.store, source, input), result);
  }
});

test("a persistence failure propagates and cannot acknowledge a staged commitment or notice", async () => {
  const f = fixture(); const failure = new Error("simulated write failure"); f.failStage(failure);
  await assert.rejects(acceptInsertion(f.store, source, input), failure);
  assert.deepEqual(f.state().commitments, []); assert.deepEqual(f.state().noticesPending, []);
  assert.equal(f.receipts().size, 0); assert.equal(f.calls.at(-1), "rollback");
});

test("R1 failure to persist the final refusal does not return a definite saved outcome", async () => {
  const f = fixture(); const failure = new Error("refusal storage unavailable");
  f.clocks(before, cutoff); f.failRefusal(failure);
  await assert.rejects(acceptInsertion(f.store, source, input), failure);
  assert.deepEqual(f.state().commitments, []); assert.deepEqual(f.state().noticesPending, []);
  assert.equal(f.receipts().size, 0);
});

test("R1 final-refusal transaction reauthorizes the original sender and tenant after rollback", async () => {
  for (const sender of [null, { tenantId: "riverside", actorId: "other", mayAcceptOwnInsertion: true, receiptAt: before },
    { tenantId: "foreign", actorId: "daniel", mayAcceptOwnInsertion: true, receiptAt: before }]) {
    const f = fixture(); f.clocks(before, cutoff); f.afterRollback(() => f.sender(sender));
    const result = await acceptInsertion(f.store, source, input);
    assert.equal(result.code, "forbidden"); assert.equal(result.requestId, null);
    assert.deepEqual(f.state().commitments, []); assert.deepEqual(f.state().noticesPending, []);
    assert.equal(f.receipts().size, 0); assert.equal(f.calls.includes("write-refusal"), false);
  }
});

test("BL-027.G1 current unknown progress, removed supporter and changed announced commitments refuse", async () => {
  for (const [change, code] of [
    [{ progress: "unknown" }, "time_unverified"],
    [{ routeVerdict: "deny" }, "known_policy_denial"],
    [{ routeVerdict: "missing_fact" }, "missing_fact"],
    [{ routeOrigin: "morning" }, "known_policy_denial"],
    [{ announcedCommitmentsUnchanged: false }, "version_conflict"],
  ] as const) {
    const f = fixture(); f.changeState(change);
    assert.equal((await acceptInsertion(f.store, source, input)).code, code);
    assert.deepEqual(f.state().commitments, []); assert.deepEqual(f.state().noticesPending, []);
  }
});

test("BL-027.A5 a YES strictly before a microsecond cutoff commits, including equivalent zones", async () => {
  // what_bug_this_catches: Date.parse rounds both instants into the same ms and
  // incorrectly refuses a valid locked YES rather than preserving strict order.
  for (const now of ["2026-10-11T14:15:00.000899Z", "2026-10-11T10:15:00.000899-04:00"]) {
    const f = fixture(); f.changeState({ lateClose: "2026-10-11T14:15:00.000900Z" }); f.clocks(now, now);
    assert.equal((await acceptInsertion(f.store, source, input)).code, "committed");
    assert.equal(f.state().commitments.length, 1);
    assert.equal(f.state().noticesPending.length, 1);
  }
});

test("BL-027.A5 crossing the microsecond cutoff after staging rolls back the success", async () => {
  // what_bug_this_catches: strict final-stage expiry must be checked without
  // rounding; a refusal before staging cannot stand in for this rollback proof.
  const f = fixture(); const close = "2026-10-11T14:15:00.000900Z";
  f.changeState({ lateClose: close }); f.clocks("2026-10-11T14:15:00.000899Z", close);
  assert.equal((await acceptInsertion(f.store, source, input)).code, "cutoff_closed");
  assert.ok(f.calls.indexOf("stage") < f.calls.indexOf("rollback"));
  assert.ok(f.calls.includes("rollback"));
  assert.deepEqual(f.state().commitments, []); assert.deepEqual(f.state().noticesPending, []);
  assert.equal(f.receipts().size, 1);
});

test("BL-027.A5 invalid calendar cutoff and invalid final clock never become authority", async () => {
  // what_bug_this_catches: Date.parse silently normalizes February30,24:00 or
  // unqualified local instants and would let the staged result be committed.
  for (const invalid of ["2026-02-30T12:00:00Z", "2026-02-28T24:00:00Z", "2026-03-01T12:00:00"]) {
    const initial = fixture(); initial.changeState({ lateClose: invalid }); initial.clocks("2026-02-28T11:00:00Z");
    assert.equal((await acceptInsertion(initial.store, source, input)).code, "time_unverified");
    assert.deepEqual(initial.state().commitments, []); assert.deepEqual(initial.state().noticesPending, []);
    const final = fixture(); final.changeState({ lateClose: "2026-03-03T12:00:00Z" });
    final.clocks("2026-02-28T11:00:00Z", invalid);
    assert.equal((await acceptInsertion(final.store, source, input)).code, "time_unverified");
    assert.ok(final.calls.includes("rollback"));
    assert.deepEqual(final.state().commitments, []); assert.deepEqual(final.state().noticesPending, []);
  }
});

test("return acceptance stays open strictly before the actual microsecond meeting start", async () => {
  // what_bug_this_catches: the return-after-start guard rounds an earlier instant
  // up to an apparent equality and rejects an otherwise valid insertion.
  const f = fixture(); f.changeState({ direction: "return", meetingStart: "2026-10-11T14:15:00.000900Z", lateClose: "2026-10-11T14:30:00Z" });
  f.clocks("2026-10-11T14:15:00.000899Z");
  assert.equal((await acceptInsertion(f.store, source, input)).code, "committed");
});

test("BL-027.A6 intake keeps strict microsecond windows and refuses unverified bounds", () => {
  // what_bug_this_catches: millisecond truncation creates a leader request too
  // early or refuses it before its actual cutoff; invalid bounds cannot create.
  const close = "2026-10-11T14:15:00.000900Z", end = "2026-10-11T14:30:00.000900Z";
  assert.deepEqual(intakeNewRequest("2026-10-11T14:15:00.000899Z", close, end), { code: "still_open" });
  assert.deepEqual(intakeNewRequest(close, close, end), { code: "with_leaders", politeReply: true, created: true });
  assert.deepEqual(intakeNewRequest("2026-10-11T14:30:00.000899Z", close, end), { code: "with_leaders", politeReply: true, created: true });
  const refusal = { code: "refused", created: false, leaderContact: true };
  assert.deepEqual(intakeNewRequest(end, close, end), refusal);
  assert.deepEqual(intakeNewRequest("2026-02-30T12:00:00Z", close, end), refusal);
  assert.deepEqual(intakeNewRequest(close, "2026-02-30T12:00:00Z", end), refusal);
  assert.deepEqual(intakeNewRequest(close, end, close), refusal);
});

test("an impossible persisted receipt instant cannot authorize a YES", async () => {
  // what_bug_this_catches: a normalized February30 receipt passes Date.parse's
  // finite check and authorizes replay/business reads as if it were verified.
  const f = fixture();
  f.sender({ tenantId: "riverside", actorId: "daniel", mayAcceptOwnInsertion: true, receiptAt: "2026-02-30T12:00:00Z" });
  assert.equal((await acceptInsertion(f.store, source, input)).code, "forbidden");
  assert.deepEqual(f.calls, ["lock-current", "commit"]);
  assert.deepEqual(f.state().commitments, []); assert.deepEqual(f.state().noticesPending, []);
  assert.equal(f.receipts().size, 0);
});


test("F1 rollback reauthorization rejects invalid refreshed receipt before second receipt access", async () => {
  // what_bug_this_catches: the confirmed-rollback fallback previously allowed
  // an invalid fresh persisted receipt to read replay state and write refusal.
  for (const receiptAt of ["2026-02-30T12:00:00Z", "2026-10-11T14:15:00.1234567Z",
    "2026-10-11T14:15:00", "2026-10-11T14:15:00+24:00"]) {
    const f = fixture(); f.clocks(before, cutoff);
    f.afterRollback(() => f.sender({ tenantId: "riverside", actorId: "daniel", mayAcceptOwnInsertion: true, receiptAt }));
    const result = await acceptInsertion(f.store, source, input);
    assert.equal(result.code, "forbidden"); assert.equal(result.requestId, null);
    assert.deepEqual(f.calls, ["lock-current", "receipt", "clock", "stage", "clock", "rollback", "lock-current", "commit"]);
    assert.deepEqual(f.state().commitments, []); assert.deepEqual(f.state().noticesPending, []);
    assert.equal(f.receipts().size, 0);
  }
});

test("a session source with no live callback cannot commit or stage", async () => {
  const f = fixture();
  const result = await acceptInsertion(f.store, { kind: "session", key: "replaced-or-missing" }, input);
  assert.equal(result.code, "forbidden");
  assert.equal(result.requestId, null);
  assert.equal(f.calls.includes("stage"), false);
  assert.equal(f.calls.includes("lock-current"), false);
  assert.equal(f.state().commitments.length, 0);
});
test("F1 rollback reauthorization preserves a valid refreshed receipt and scoped refusal", async () => {
  const f = fixture(); f.clocks(before, cutoff);
  f.afterRollback(() => f.sender({ tenantId: "riverside", actorId: "daniel", mayAcceptOwnInsertion: true,
    receiptAt: "2026-10-11T14:14:59.000001Z" }));
  const result = await acceptInsertion(f.store, source, input);
  assert.equal(result.code, "cutoff_closed"); assert.equal(result.requestId, null);
  assert.deepEqual(f.calls, ["lock-current", "receipt", "clock", "stage", "clock", "rollback", "lock-current", "receipt", "write-refusal", "commit"]);
  assert.equal(f.receipts().size, 1);
  assert.deepEqual([...f.receipts().values()][0], { digest: acceptanceDigest({ tenantId: "riverside", actorId: "daniel" }, input), result });
  assert.deepEqual(f.state().commitments, []); assert.deepEqual(f.state().noticesPending, []);
});

test("two session YES commands compete for one outbound slot and preserve the other commitments", async () => {
  for (const order of [["daniel", "ruth"], ["ruth", "daniel"]]) {
    const f = fixture();
    const fixed = ["fixed-outbound", "ana-return"].map(requestId => ({
      requestId, offerId: "original-" + requestId, driverId: "original-driver",
      commandId: "original-" + requestId, pickupWindow: "original-window",
    }));
    f.changeState({ commitments: structuredClone(fixed) });
    f.afterCommit(() => f.prompts([]));
    const commands = order.map(actorId => {
      const sessionId = "session-" + actorId;
      f.sourceSender(sessionId, { tenantId: "riverside", actorId, mayAcceptOwnInsertion: true, receiptAt: before });
      const session: AcceptanceSource = { kind: "session", key: sessionId,
        async current() { return { tenantId: "riverside", actorId, sessionId }; } };
      const command = { commandId: "yes-" + actorId, offerId: "offer-" + actorId,
        expectedOfferVersion: 3, expectedInputVersion: 7, expectedProgressVersion: 2 };
      return { session, command };
    });
    const results = await Promise.all(commands.map(({ session, command }) => acceptInsertion(f.store, session, command)));
    assert.deepEqual(results.map(result => result.code), ["committed", "already_covered"]);
    assert.deepEqual(results[1]!.visible, { driverText: "covered" });
    assert.deepEqual(f.state().commitments, [...fixed, {
      requestId: "ana-outbound", offerId: "offer-" + order[0], driverId: order[0],
      commandId: "yes-" + order[0], pickupWindow: "offered-window",
    }]);
    assert.equal(f.state().noticesPending.length, 1);
    for (const [i, { session, command }] of commands.entries()) {
      assert.deepEqual(await acceptInsertion(f.store, session, command), results[i]);
    }
    assert.equal(f.receipts().size, 2);
    assert.equal(f.calls.filter(call => call === "stage").length, 1);
  }
});

test("cutoff at the post-lock clock records only the refusal", async () => {
  const f = fixture();
  const original = structuredClone(f.state());
  f.clocks(cutoff);
  const response = await acceptInsertion(f.store, source, input);
  assert.equal(response.code, "cutoff_closed");
  assert.deepEqual(f.state(), original);
  assert.equal(f.receipts().size, 1);
  assert.deepEqual(f.calls, ["lock-current", "receipt", "clock", "write-refusal", "commit"]);
});
