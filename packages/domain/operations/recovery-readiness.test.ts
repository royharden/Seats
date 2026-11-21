import assert from "node:assert/strict";
import { test } from "node:test";
import { recoveryReadiness, type ReplayReceipt } from "./recovery-readiness.ts";

const identity = { tenantId: "ward-a", backupId: "backup-a", restoreId: "drill-a" };
const target = { ...identity, suppression: { streamId: "choices", after: 4, through: 5 },
  deletion: { streamId: "deletes", after: 8, through: 9 } };
const restore = { ...identity, suppression: 4, deletion: 8 };
const stop: ReplayReceipt = { ...identity, ...target.suppression, journal: "suppression",
  status: "complete", appliedThrough: 5 };
const erase: ReplayReceipt = { ...identity, ...target.deletion, journal: "deletion",
  status: "complete", appliedThrough: 9 };

test("hold at restore and after either first replay", () => {
  assert.equal(recoveryReadiness(target), "hold");
  assert.equal(recoveryReadiness(target, restore), "hold");
  assert.equal(recoveryReadiness(target, restore, stop), "hold");
  assert.equal(recoveryReadiness(target, restore, null, erase), "hold");
});

test("reject missing, invalid and stale backup watermarks for each journal", () => {
  for (const journal of ["suppression", "deletion"] as const) {
    for (const value of [undefined, null, "4", -1, NaN, Infinity, 2.5, 2 ** 53, restore[journal] - 1]) {
      assert.equal(recoveryReadiness(target, { ...restore, [journal]: value }, stop, erase), "hold");
    }
    for (const through of [-1, target[journal].after - 1, NaN, Infinity, 2 ** 53]) {
      const invalid = { ...target, [journal]: { ...target[journal], through } };
      assert.equal(recoveryReadiness(invalid, restore, stop, erase), "hold");
    }
  }
});

test("bind all three receipts to the expected tenant, backup and restore attempt", () => {
  for (const key of ["tenantId", "backupId", "restoreId"] as const) {
    const other = { [key]: "other" };
    assert.equal(recoveryReadiness(target, { ...restore, ...other }, stop, erase), "hold");
    assert.equal(recoveryReadiness(target, restore, { ...stop, ...other }, erase), "hold");
    assert.equal(recoveryReadiness(target, restore, stop, { ...erase, ...other }), "hold");
    assert.equal(recoveryReadiness(target, { ...restore, ...other }, { ...stop, ...other },
      { ...erase, ...other }), "hold");
  }
});

test("refuse swapped journals, wrong streams, gaps, stale or unpinned heads", () => {
  assert.equal(recoveryReadiness(target, restore, erase, stop), "hold");
  for (const receipt of [stop, erase]) {
    for (const change of [{ journal: receipt === stop ? erase.journal : stop.journal },
      { streamId: "other" }, { after: receipt.after + 1 }, { through: receipt.through - 1 },
      { through: receipt.through + 1 }, { appliedThrough: receipt.through - 1 }]) {
      const changed = { ...receipt, ...change };
      assert.equal(recoveryReadiness(target, restore, receipt === stop ? changed : stop,
        receipt === erase ? changed : erase), "hold");
    }
  }
});

test("one complete stream cannot serve as two independent journals by relabeling it", () => {
  const duplicatedTarget = { ...target, deletion: { ...target.suppression } };
  const duplicatedRestore = { ...restore, deletion: restore.suppression };
  const relabeled = { ...stop, journal: "deletion" } as const;
  assert.equal(recoveryReadiness(duplicatedTarget, duplicatedRestore, stop, relabeled), "hold");
});

test("partial and failed replay stay held even if the other journal is complete", () => {
  for (const status of ["partial", "failed"] as const) {
    assert.equal(recoveryReadiness(target, restore, { ...stop, status }, erase), "hold");
    assert.equal(recoveryReadiness(target, restore, stop, { ...erase, status }), "hold");
  }
});

test("stale notice and tombstone replay in a synthetic restore before checkpoint", () => {
  const restored = { queued: new Set(["old-notice"]), records: new Set(["deleted-rider"]),
    accessOpen: false, sendsOpen: false, sent: [] };
  assert.equal(recoveryReadiness(target, restore), "hold");
  assert.ok(restored.queued.delete("old-notice"));
  assert.equal(recoveryReadiness(target, restore, stop), "hold");
  assert.ok(restored.records.delete("deleted-rider"));
  for (let repeat = 0; repeat < 2; repeat++) {
    assert.equal(recoveryReadiness(target, restore, stop, erase), "replay-complete");
    assert.deepEqual(restored, { queued: new Set(), records: new Set(),
      accessOpen: false, sendsOpen: false, sent: [] });
  }
});
