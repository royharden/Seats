import assert from "node:assert/strict";
import { test } from "node:test";
import type { Tx } from "@seats/db";
import type { AuthorizedContext, CommandEnvelope } from "@seats/shared";
import { CAPABILITY } from "../src/member-facts-placeholder.ts";
import { screenStandingMessage } from "../src/standing-rides.ts";

const tenant = "10000000-0000-4000-8000-000000000001";
const otherTenant = "10000000-0000-4000-8000-000000000002";
const standingId = "10000000-0000-4000-8000-000000000003";
const contactId = "10000000-0000-4000-8000-000000000004";
const otherPerson = "10000000-0000-4000-8000-000000000005";
const commandId = "10000000-0000-4000-8000-000000000006";
const sql = "SELECT contact_id::text, stopped_at IS NOT NULL AS stopped FROM standing_ride WHERE tenant_id = $1::uuid AND standing_id = $2::uuid";

function scripted(rows: Array<{ contact_id: string; stopped: boolean }>) {
  const calls: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
  const tx = {
    async query<T extends Record<string, unknown>>(text: string, params?: readonly unknown[]): Promise<T[]> {
      calls.push({ sql: text, params });
      return rows as unknown as T[];
    },
  } as Tx;
  return { tx, calls };
}

function authorized(capabilities: readonly string[] = [CAPABILITY.messagingWorker], tenantId = tenant): AuthorizedContext {
  return { actorId: contactId, tenantId, capabilities };
}

function envelope(payload: Record<string, unknown>, tenantContext = tenant): CommandEnvelope {
  return { command_id: commandId, expected_version: 0, tenant_context: tenantContext, payload };
}

const active = { contact_id: contactId, stopped: false };

test("a tenant mismatch returns forbidden and does not query", async () => {
  const db = scripted([active]);
  const result = await screenStandingMessage(db.tx, authorized(), envelope({
    standing_id: standingId, sender_person_id: contactId, intent: "leave_out",
  }, otherTenant));
  assert.deepEqual(result, { family: "forbidden" });
  assert.equal(db.calls.length, 0);
});

test("a caller without the messaging worker capability returns forbidden and does not query", async () => {
  const db = scripted([active]);
  const result = await screenStandingMessage(db.tx, authorized(["member"]), envelope({
    standing_id: standingId, sender_person_id: contactId, intent: "leave_out",
  }));
  assert.deepEqual(result, { family: "forbidden" });
  assert.equal(db.calls.length, 0);
});

test("no row returns ignored with a neutral reply", async () => {
  const db = scripted([]);
  const result = await screenStandingMessage(db.tx, authorized(), envelope({
    standing_id: standingId, sender_person_id: contactId, intent: "leave_out",
  }));
  assert.deepEqual(result, { family: "ignored", reply: "neutral" });
  assert.deepEqual(db.calls, [{ sql, params: [tenant, standingId] }]);
});

test("a stopped ride returns ignored with a neutral reply", async () => {
  const db = scripted([{ contact_id: contactId, stopped: true }]);
  const result = await screenStandingMessage(db.tx, authorized(), envelope({
    standing_id: standingId, sender_person_id: contactId, intent: "stop",
  }));
  assert.deepEqual(result, { family: "ignored", reply: "neutral" });
});

test("a sender who is not the contact returns ignored with a neutral reply", async () => {
  const db = scripted([active]);
  const result = await screenStandingMessage(db.tx, authorized(), envelope({
    standing_id: standingId, sender_person_id: otherPerson, intent: "confirm_review",
  }));
  assert.deepEqual(result, { family: "ignored", reply: "neutral" });
});

test("intent other returns ignored with a neutral reply", async () => {
  const db = scripted([active]);
  const result = await screenStandingMessage(db.tx, authorized(), envelope({
    standing_id: standingId, sender_person_id: contactId, intent: "other",
  }));
  assert.deepEqual(result, { family: "ignored", reply: "neutral" });
});

test("the contact on a ride that is not stopped returns from_contact and that contact id", async () => {
  const db = scripted([active]);
  const result = await screenStandingMessage(db.tx, authorized(), envelope({
    standing_id: standingId, sender_person_id: contactId, intent: "leave_out",
  }));
  assert.deepEqual(result, { family: "from_contact", contactId });
  assert.deepEqual(db.calls, [{ sql, params: [tenant, standingId] }]);
});
