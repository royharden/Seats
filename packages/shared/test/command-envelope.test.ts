// Command envelope parse. Opens no database connection.
import assert from "node:assert/strict";
import test from "node:test";
import { commandEnvelopeSchema } from "../src/envelope.ts";

const commandId = "a5000000-0000-4000-8000-000000000001";
const tenantContext = "b5000000-0000-4000-8000-000000000002";

function envelope(overrides: Record<string, unknown> = {}) {
  return {
    command_id: commandId,
    expected_version: 0,
    tenant_context: tenantContext,
    payload: { ok: true },
    ...overrides,
  };
}

test("a valid envelope keeps the payload", () => {
  const parsed = commandEnvelopeSchema.safeParse(envelope());
  assert.equal(parsed.success, true);
  if (!parsed.success) return;
  assert.deepEqual(parsed.data.payload, { ok: true });
});

test("a negative or fractional expected_version fails", () => {
  assert.equal(commandEnvelopeSchema.safeParse(envelope({ expected_version: -1 })).success, false);
  assert.equal(commandEnvelopeSchema.safeParse(envelope({ expected_version: 1.5 })).success, false);
});

test("bad or missing identifiers fail", () => {
  assert.equal(commandEnvelopeSchema.safeParse(envelope({ command_id: "not-a-uuid" })).success, false);
  assert.equal(commandEnvelopeSchema.safeParse(envelope({ tenant_context: "not-a-uuid" })).success, false);
  const missing = envelope();
  delete (missing as { command_id?: string }).command_id;
  assert.equal(commandEnvelopeSchema.safeParse(missing).success, false);
});

test("null payload succeeds and an extra key is stripped", () => {
  const parsed = commandEnvelopeSchema.safeParse(envelope({ payload: null, ack: true }));
  assert.equal(parsed.success, true);
  if (!parsed.success) return;
  assert.equal(parsed.data.payload, null);
  assert.equal(Object.hasOwn(parsed.data, "ack"), false);
});
