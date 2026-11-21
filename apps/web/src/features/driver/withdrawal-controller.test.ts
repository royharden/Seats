import assert from "node:assert/strict";
import { test } from "node:test";
import { createWithdrawalController, type WithdrawalChoice, type WithdrawalState } from "./withdrawal-controller.ts";
import { createWithdrawalSource, type WithdrawalResult } from "./withdrawal-source.ts";
import { createDriverRefreshController } from "./refresh-controller.ts";
const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const choice: WithdrawalChoice = { occurrenceId: id(1), offerId: id(2), expectedVersion: 7, legs: ["outbound", "return"] };

test("loading current own offers never withdraws; only an explicit current choice dispatches", async () => {
  let posts = 0, refreshes = 0; const states: WithdrawalState[] = [];
  const controller = createWithdrawalController({ hasUncertainIntent: () => false,
    withdraw: async () => { posts++; return { kind: "saved", offerId: id(2), version: 8 }; } }, state => states.push(state), () => { refreshes++; });
  controller.setChoices([choice]); assert.equal(posts, 0);
  await controller.withdraw(id(9)); assert.equal(posts, 0);
  await controller.withdraw(id(2)); assert.equal(posts, 1); assert.equal(refreshes, 1); assert.equal(states.at(-1)?.kind, "saved");
  await controller.withdraw(id(2)); assert.equal(posts, 1);
});

test("unknown withdrawal pins current target despite refresh/new choice and retries original envelope", async () => {
  const bodies: string[] = []; const states: WithdrawalState[] = []; let refreshes = 0;
  const source = createWithdrawalSource({ currentWard: () => id(3), currentSessionGeneration: () => "own", lifecycleSignal: new AbortController().signal,
    csrf: async () => "csrf", newCommandId: () => id(4), fetcher: async (_url, init) => { bodies.push(String(init?.body));
      if (bodies.length === 1) throw Error("lost reply"); return Response.json({ family: "already_applied", commandId: id(4), offerId: id(2), committedVersion: 8 }); } });
  const controller = createWithdrawalController(source, state => states.push(state), () => { refreshes++; });
  const draft = { ...choice }; controller.setChoices([draft]); draft.offerId = id(9); await controller.withdraw(id(2));
  assert.equal(states.at(-1)?.kind, "uncertain");
  controller.setChoices([{ ...choice, offerId: id(8), expectedVersion: 99 }]); await controller.withdraw(id(8));
  assert.equal(bodies.length, 1); await controller.retry();
  assert.equal(bodies.length, 2); assert.equal(bodies[0], bodies[1]); assert.equal(refreshes, 1); assert.equal(states.at(-1)?.kind, "saved");
});

test("clear and dispose ignore a late committed result without refresh or private-state resurrection", async () => {
  for (const operation of ["clear", "dispose"] as const) {
    let finish!: (value: WithdrawalResult) => void, refreshes = 0; const states: WithdrawalState[] = [];
    const controller = createWithdrawalController({ hasUncertainIntent: () => false, withdraw: () => new Promise(resolve => { finish = resolve; }) },
      state => states.push(state), () => { refreshes++; });
    controller.setChoices([choice]); const pending = controller.withdraw(id(2)); controller[operation]();
    finish({ kind: "saved", offerId: id(2), version: 8 }); await pending;
    assert.equal(refreshes, 0); assert.notEqual(states.at(-1)?.kind, "saved");
    await controller.withdraw(id(2)); assert.equal(refreshes, 0);
  }
});

test("definite conflict waits for fresh own choices; refresh callback failure cannot resend a saved withdrawal", async () => {
  let calls = 0; const states: WithdrawalState[] = [];
  const controller = createWithdrawalController({ hasUncertainIntent: () => false, withdraw: async () => ++calls === 1
    ? { kind: "refused", family: "version_conflict" } : { kind: "saved", offerId: id(2), version: 9 } }, state => states.push(state), () => { throw Error("refresh failed"); });
  controller.setChoices([choice]); await controller.withdraw(id(2)); assert.equal(states.at(-1)?.kind, "refused");
  await controller.withdraw(id(2)); assert.equal(calls, 1);
  controller.setChoices([{ ...choice, expectedVersion: 8 }]); await controller.withdraw(id(2)); await controller.retry();
  assert.equal(calls, 2); assert.equal(states.at(-1)?.kind, "saved");
});

test("mounted refresh composition holds the new withdrawal just as it holds an uncertain new offer", async () => {
  let offerUnknown = false, applied = 0, loads = 0;
  const source = createWithdrawalSource({ currentWard: () => id(3), currentSessionGeneration: () => "own", lifecycleSignal: new AbortController().signal,
    csrf: async () => "csrf", fetcher: async () => { throw Error("possible commit"); } });
  const refresh = createDriverRefreshController({ hasUncertainIntent: () => offerUnknown || source.hasUncertainIntent() }, {
    loading() {}, load: async () => { loads++; return { kind: "unavailable" }; }, apply() { applied++; },
  });
  const controller = createWithdrawalController(source, () => {}, () => {}, () => !offerUnknown);
  controller.setChoices([choice]); offerUnknown = true; await controller.withdraw(id(2)); assert.equal(source.hasUncertainIntent(), false);
  assert.equal(await refresh.refresh(), "held"); offerUnknown = false;
  await controller.withdraw(id(2)); assert.equal(source.hasUncertainIntent(), true);
  assert.equal(await refresh.refresh(), "held"); assert.equal(loads, 0); assert.equal(applied, 0);
});
