import assert from "node:assert/strict";
import { test } from "node:test";
import type { Tx } from "@seats/db";
import { invalidateEventRevision } from "./event-revision-invalidation.ts";

const actor = { tenantId: "ward", actorId: "leader", capabilities: ["super-leader"] };
const edit = { occurrenceId: "event", action: "revise" as const, previousRevision: 3, revision: 4, inputVersion: 9 };

function recordingTx(reply: { installed: boolean }[]) {
  const calls: (readonly unknown[])[] = [];
  const tx: Tx = { async query<T>(sql: string, params: readonly unknown[] = []) {
    assert.match(sql, /JOIN public\.occurrence/);
    calls.push(params);
    return reply as T[];
  }};
  return { tx, calls };
}
for (const action of ["revise", "cancel"] as const) {
  test(action + " requires the exact new transition and caller context", async () => {
    const { tx, calls } = recordingTx([{ installed: true }]);
    await invalidateEventRevision(tx, actor, { ...edit, action });
    assert.deepEqual(calls, [["ward","event",3,4,9,action === "revise" ? "scheduled" : "cancelled","leader"]]);
  });
}
test("missing, duplicate and false witnesses abort the caller", async () => {
  for (const rows of [[], [{ installed: true },{ installed: true }], [{ installed: false }]]) {
    await assert.rejects(invalidateEventRevision(recordingTx(rows).tx, actor, edit), /invalidation unavailable/);
  }
});
test("bad versions fail before SQL and query errors propagate", async () => {
  const { tx, calls } = recordingTx([]);
  for (const change of [{ revision: 5 },{ previousRevision: 0 },{ inputVersion: -1 }]) {
    await assert.rejects(invalidateEventRevision(tx, actor, { ...edit, ...change }), /Invalid event revision/);
  }
  assert.equal(calls.length, 0);
  await assert.rejects(invalidateEventRevision({ query: async () => { throw Error("transaction aborted"); } }, actor, edit), /transaction aborted/);
});
