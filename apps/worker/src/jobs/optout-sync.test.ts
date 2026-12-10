/** R1 exit 3: start ordering. The first opt-out pass finishes before anything that can send a text
 * is started. No database and no network: the pool is a scripted recorder and Twilio is a stub. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Pool } from "pg";
import { readFileSync } from "node:fs";
import { startSendersAfterOptOutSync } from "./optout-sync.ts";

test("wiring: in Twilio mode the worker entry starts both senders only inside the after-sync callback", () => {
  const source = readFileSync(new URL("../bootstrap/local-publication-binding.ts", import.meta.url), "utf8");
  const branch = source.slice(source.indexOf('if (sms.kind === "twilio") {'), source.indexOf("const key = env.LOCAL_PUBLICATION_WITNESS_KEY"));
  const callback = /await startSendersAfterOptOutSync\(pool, sms\.provider, \(\) => \{([\s\S]*?)\n    \}, \{ log \}\);/.exec(branch)?.[1] ?? "";
  for (const sender of ["startLocalNoticeRelease(", "startLocalEventReminderRelease("]) {
    assert.equal(branch.split(sender).length - 1, 1, `${sender} appears once in the Twilio branch`);
    assert.ok(callback.includes(sender), `${sender} is started by the after-sync callback, not beside it`);
  }
  // main.ts builds the binding (and so finishes the pass) before startWorker subscribes to messaging.dispatch.
  const main = readFileSync(new URL("../main.ts", import.meta.url), "utf8");
  assert.ok(main.includes("await startWorker(await localPublicationBindingFromEnv(process.env));"));
});

const member = "+15550127001";
const stopText = { sid: `SM${"0".repeat(31)}1`, from: member, body: "STOP", sentAt: new Date("2026-12-13T14:00:00Z") };

function recorder() {
  const order: string[] = [];
  const pool = { async query(sql: string) {
    for (const name of ["seats_twilio_inbound_seen", "seats_twilio_reply_consent", "seats_twilio_inbound_advance"]) {
      if (sql.includes(name)) { order.push(name); return { rows: [{ seen: null, known: true }] }; }
    }
    assert.fail("unexpected SQL: " + sql);
  } } as unknown as Pool;
  // What the binding starts: the release loops, whose first act is a provider submit.
  const startSenders = () => { order.push("senders-started", "submit"); };
  return { order, pool, startSenders };
}

test("the STOP read from Twilio is stored and the pass recorded before any sender starts", async () => {
  const r = recorder();
  const events: Record<string, unknown>[] = [];
  const provider = { listInbound: async () => { r.order.push("list"); return { messages: [stopText], unusable: 0, newestSentAt: stopText.sentAt }; } };
  const loop = await startSendersAfterOptOutSync(r.pool, provider, r.startSenders, { log: e => events.push(e), retryMs: 0 });
  loop.stop();
  assert.deepEqual(r.order, ["seats_twilio_inbound_seen", "list", "seats_twilio_reply_consent", "seats_twilio_inbound_advance", "senders-started", "submit"]);
  assert.deepEqual(events, [{ event: "optout-sync", phase: "start", read: 1, stops: 1, starts: 0, unusable: 0 }]);
  assert.equal(JSON.stringify(events).includes(member), false);
});

test("a list Twilio will not give is tried three times, logged each time, and then sending starts", async () => {
  const r = recorder();
  const events: Record<string, unknown>[] = [];
  const provider = { listInbound: async () => { r.order.push("list"); return null; } };
  const loop = await startSendersAfterOptOutSync(r.pool, provider, r.startSenders, { log: e => events.push(e), retryMs: 0 });
  loop.stop();
  assert.deepEqual(r.order.filter(step => step !== "seats_twilio_inbound_seen"), ["list", "list", "list", "senders-started", "submit"]);
  assert.equal(r.order.includes("seats_twilio_inbound_advance"), false, "an unread list is never recorded as seen");
  assert.deepEqual(events.map(e => e.event), ["optout-sync-error", "optout-sync-error", "optout-sync-error", "optout-sync-start-incomplete"]);
  assert.equal(events[0]!.error, "twilio-list-unreadable");
});

test("a pass that fails on the first try and succeeds on the second still finishes before senders start", async () => {
  const r = recorder();
  let calls = 0;
  const provider = { listInbound: async () => { r.order.push("list"); return ++calls === 1 ? null : { messages: [], unusable: 1, newestSentAt: stopText.sentAt }; } };
  const events: Record<string, unknown>[] = [];
  const loop = await startSendersAfterOptOutSync(r.pool, provider, r.startSenders, { log: e => events.push(e), retryMs: 0 });
  loop.stop();
  assert.deepEqual(r.order.slice(-3), ["seats_twilio_inbound_advance", "senders-started", "submit"]);
  assert.ok(events.some(e => e.error === "unusable-incoming-texts" && e.count === 1), "an unusable incoming text is reported");
});
