import assert from "node:assert/strict";
import test from "node:test";
import { createHistoryController, BLOCKED_NOTICE } from "./controller.ts";
import { historyLines } from "./history-view.ts";
import type { HistoryRead, HistoryService, PickerRead } from "./service.ts";

const history: HistoryRead = { outcome: "allowed", history: { kind: "rider", hasEarlier: true, rows: [{ id: "ride", sunday: "2026-10-11", direction: "home", state: "assigned", lastShownAt: "2026-10-11T18:00:00Z", driverFirstName: "Tomas", vehicle: "blue van", pickupAddress: "PRIVATE-ADDRESS", requestedByName: "Lucia" }] } };
const picker: PickerRead = { state: "list", search: false, directory: false, absentPersonDisclosed: false, leaderRoute: "Not on this list? Ask the ward's leaders to set up an unpairing", people: [{ pairingId: "past-pairing", label: "Tomas, driver", sunday: "2026-10-11", role: "driver" }] };
const service = (patch: Partial<HistoryService> = {}): HistoryService => ({ history: async () => structuredClone(history), picker: async () => structuredClone(picker), block: async () => ({ state: "blocked" }), ...patch });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((done) => { resolve = done; }); return { promise, resolve }; }

 test("history controller clears private rows before reauthorization and on unavailable/refused responses", async () => {
  // what_bug_this_catches: a failed network or newly removed guardian leaving yesterday's private rows visible.
  const pending = deferred<HistoryRead>(); let next = false;
  const controller = createHistoryController(service({ history: async () => next ? pending.promise : structuredClone(history) }), () => {});
  await controller.refresh(); assert.equal(controller.state.history?.rows.length, 1);
  next = true; const loading = controller.refresh(true);
  assert.equal(controller.state.phase, "loading"); assert.equal(controller.state.history, undefined);
  pending.resolve({ outcome: "refused" }); await loading;
  assert.equal(controller.state.phase, "refused"); assert.equal(JSON.stringify(controller.state).includes("PRIVATE-ADDRESS"), false);
  const failed = createHistoryController(service({ history: async () => { throw new Error("network"); } }), () => {});
  await failed.refresh(); assert.equal(failed.state.phase, "unavailable"); assert.equal(failed.state.history, undefined);
});

test("late responses after clear, dispose or a newer request never repopulate a private screen", async () => {
  // what_bug_this_catches: back-navigation/logout races and the first of two loads overwriting current authorization.
  const late = deferred<HistoryRead>(); const controller = createHistoryController(service({ history: () => late.promise }), () => {});
  const loading = controller.refresh(); controller.clear(); late.resolve(history); await loading;
  assert.equal(controller.state.history, undefined); assert.equal(controller.state.phase, "idle");
  const older = deferred<HistoryRead>(); let first = true;
  const replacement = createHistoryController(service({ history: async () => { if (first) { first = false; return older.promise; } return { outcome: "refused" }; } }), () => {});
  const old = replacement.refresh(); await replacement.refresh(); older.resolve(history); await old;
  assert.equal(replacement.state.phase, "refused"); assert.equal(replacement.state.history, undefined);
  const disposed = deferred<HistoryRead>(); const dead = createHistoryController(service({ history: () => disposed.promise }), () => {});
  const awaiting = dead.refresh(); dead.dispose(); disposed.resolve(history); await awaiting; assert.equal(dead.state.history, undefined);
});

test("confirmation uses only a listed opaque token and command ID once, then clears all private state", async () => {
  // what_bug_this_catches: arbitrary person IDs reaching the command, double clicks or continuing to display the old picker.
  const calls: unknown[] = []; const pending = deferred<{ state: "blocked" }>();
  const controller = createHistoryController(service({ block: async (query) => { calls.push(query); return pending.promise; } }), () => {}, () => "command-one");
  await controller.openPicker(); controller.select("not-listed"); await controller.confirm(); assert.equal(calls.length, 0);
  controller.select("past-pairing"); const confirming = controller.confirm(); await controller.confirm();
  assert.deepEqual(calls, [{ pairingId: "past-pairing", commandId: "command-one" }]);
  assert.equal(controller.state.picker, undefined); assert.equal(controller.state.selected, undefined);
  pending.resolve({ state: "blocked" }); await confirming;
  assert.equal(controller.state.message, BLOCKED_NOTICE); assert.equal(controller.state.picker, undefined);
  await controller.confirm(); assert.equal(calls.length, 1);
});

test("pending journal reconciliation is explicit and failed picker never restores old rows", async () => {
  // what_bug_this_catches: falsely claiming recoverability or retaining history behind a failed picker read.
  const controller = createHistoryController(service({ block: async () => ({ state: "pending-durable-reconciliation" }) }), () => {});
  await controller.openPicker(); controller.select("past-pairing"); await controller.confirm();
  assert.equal(controller.state.message.includes("Durable reconciliation is pending"), true);
  const refused = createHistoryController(service({ picker: async () => ({ state: "refused" }) }), () => {});
  await refused.refresh(); await refused.openPicker(); assert.equal(refused.state.history, undefined); assert.equal(refused.state.phase, "refused");
});

test("controller state and text minimize network/source extras and retain assigned/last-shown wording", async () => {
  // what_bug_this_catches: spreads retaining requester IDs, other riders, phones/notes or using raw HTML for first names.
  const injected = structuredClone(history);
  if (injected.outcome !== "allowed" || injected.history.kind !== "rider") return;
  Object.assign(injected.history.rows[0]!, { phone: "PHONE-PRIVATE", otherRiderNames: ["OTHER-RIDER-PRIVATE"], requestedById: "REQUESTER-ID-PRIVATE", note: "NOTE-PRIVATE" });
  const controller = createHistoryController(service({ history: async () => injected }), () => {});
  await controller.refresh();
  for (const sentinel of ["PHONE-PRIVATE", "OTHER-RIDER-PRIVATE", "REQUESTER-ID-PRIVATE", "NOTE-PRIVATE"]) assert.equal(JSON.stringify(controller.state).includes(sentinel), false);
  const data = controller.state.history!; const lines = historyLines(data);
  assert.equal(lines[0]?.includes("last shown 2026-10-11T18:00:00Z"), true);
  assert.equal(lines[0]?.includes("requested by Lucia"), true); assert.equal(lines[0]?.includes("completed"), false);
  const changed = controller.state; if (changed.history?.kind === "rider") changed.history.rows[0]!.pickupAddress = "MUTATED";
  assert.equal(JSON.stringify(controller.state).includes("MUTATED"), false);
});
