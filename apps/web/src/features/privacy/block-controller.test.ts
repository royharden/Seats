import assert from "node:assert/strict";
import test from "node:test";
import { createPrivacyBlockController, type PrivacyBlockClient, type PrivacyCommandResponse } from "./block-controller.ts";
test("late privacy command after logout cannot restore private state", async () => {
  // what_bug_this_catches: logout/ward changes racing a successful command and revealing old preferences.
  let resolve!: (value: PrivacyCommandResponse) => void;
  const client: PrivacyBlockClient = { ownBlocks: async () => [{ blockId: "b", createdAt: "2026-10-10T12:00:00Z" }],
    create: () => new Promise(done => { resolve = done; }), remove: async () => ({ family: "forbidden" }) };
  const controller = createPrivacyBlockController(client, () => {});
  await controller.load(); const pending = controller.create("command", "selection", "history"); controller.clear();
  resolve({ family: "committed", blockId: "b", durability: "pending-reconciliation" }); await pending;
  assert.deepEqual(controller.state, { kind: "signed-out" });
});
test("failed reauthorization clears prior private state without claiming success", async () => {
  // what_bug_this_catches: keeping cached blocks after current authority has been removed.
  const client: PrivacyBlockClient = { ownBlocks: async () => [{ blockId: "b", createdAt: "2026-10-10T12:00:00Z" }],
    create: async () => ({ family: "forbidden" }), remove: async () => ({ family: "forbidden" }) };
  const controller = createPrivacyBlockController(client, () => {}); await controller.load(); await controller.remove("c", "b");
  assert.deepEqual(controller.state, { kind: "unavailable" });
});
test("uncertain network outcome never becomes optimistic applied state", async () => {
  const client: PrivacyBlockClient = { ownBlocks: async () => [], create: async () => { throw new Error("connection lost"); }, remove: async () => ({ family: "forbidden" }) };
  const controller = createPrivacyBlockController(client, () => {}); await controller.load(); await controller.create("c", "s", "history");
  assert.deepEqual(controller.state, { kind: "unavailable" });
});
test("committed pending choice clears private rows without fetching through the new hold", async () => {
  // what_bug_this_catches: a successful choice immediately re-reading private data while recovery is pending.
  let reads = 0;
  const client: PrivacyBlockClient = { ownBlocks: async () => { reads++; return [{ blockId: "private", createdAt: "2026-10-10T12:00:00Z" }]; },
    create: async () => ({ family: "committed", blockId: "new", durability: "pending-reconciliation" }), remove: async () => ({ family: "forbidden" }) };
  const controller = createPrivacyBlockController(client, () => {}); await controller.load(); await controller.create("c", "s", "history");
  assert.deepEqual(controller.state, { kind: "pending-reconciliation" }); assert.equal(reads, 1);
});
