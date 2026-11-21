import assert from "node:assert/strict";
import { test } from "node:test";
import { guardPublicationActivity } from "./publication-activity.ts";
import type { LeaderPublicationClient, PreparedPublication } from "../features/leader/publication-client.ts";
const prepared: PreparedPublication = { proposalId: "proposal", expected: { tenant: "2", input: "3", progress: "4", occurrence: "1", plan: "0", policy: "p", config: "c" },
  mode: "weekly_automatic", coveredLegs: 1, unmetLegs: 1 };
test("lost publication holds root navigation; GET never resolves it or permits new publication IDs", async () => {
  let publishes = 0, prepares = 0, reads = 0;
  const base: LeaderPublicationClient = { current: async () => { reads++; return { status: 200, body: { publication: "current" } }; },
    prepare: async () => { prepares++; return { status: 200, body: prepared }; }, publish: async (value, commandId) => {
      publishes++; assert.deepEqual(value, prepared); assert.equal(commandId, "original-id"); throw Error("response lost");
    } };
  const guard = guardPublicationActivity(base);
  const sending = guard.client.publish(prepared, "original-id"); assert.equal(guard.hasUncertainIntent(), true);
  await assert.rejects(sending); await guard.client.current(); assert.equal(reads, 1); assert.equal(guard.hasUncertainIntent(), true);
  await guard.client.prepare("9"); await guard.client.publish(prepared, "replacement-id");
  assert.equal(publishes, 1); assert.equal(prepares, 0);
  assert.deepEqual(guard.originalPublication(), { prepared, commandId: "original-id" });
  const detached = guard.originalPublication()!; detached.prepared.expected.input = "999";
  assert.equal(guard.originalPublication()!.prepared.expected.input, "3", "reconciliation getter cannot edit original tuple");
  guard.clear(); assert.equal(guard.originalPublication(), null); assert.equal(guard.hasUncertainIntent(), false);
});
test("malformed success is uncertain; definite refusal and observed receipt do not hold navigation", async () => {
  for (const [response, held] of [[{ status: 200, body: {} }, true], [{ status: 503, body: { family: "transaction_uncertain" } }, true],
    [{ status: 409, body: { family: "version_conflict" } }, false], [{ status: 409, body: { family: "committed" } }, true],
    [{ status: 200, body: { family: "committed", planId: "saved-plan" } }, false]] as const) {
    const guard = guardPublicationActivity({ current: async () => response, prepare: async () => response, publish: async () => response });
    await guard.client.publish(prepared, "original-id"); assert.equal(guard.hasUncertainIntent(), held);
    assert.equal(guard.originalPublication() !== null, held);
  }
});
test("security clear erases the original before a late publish answer; it cannot restore the old tuple", async () => {
  let complete!: (value: { status: number; body: unknown }) => void;
  const guard = guardPublicationActivity({ current: async () => ({ status: 200, body: {} }), prepare: async () => ({ status: 200, body: {} }),
    publish: () => new Promise(resolve => { complete = resolve; }) });
  const sending = guard.client.publish(prepared, "original-id"); assert.ok(guard.originalPublication());
  guard.clear(); complete({ status: 200, body: { family: "committed", planId: "old-plan" } });
  assert.deepEqual(await sending, { status: 0, body: { family: "stale_session" } });
  assert.equal(guard.originalPublication(), null); assert.equal(guard.hasUncertainIntent(), false);
});
