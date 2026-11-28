import { randomUUID } from "node:crypto";
import type { AuthorizedContext, Clock, CommandEnvelope, CommandResult } from "@seats/shared";
import { canonicalDigest } from "@seats/shared";

export interface Tx {
  query<T extends Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]>;
}

export interface MarkerPayload {
  label: string;
  intent: string;
}

interface ReceiptRow extends Record<string, unknown> {
  payload_digest: string;
  result: CommandResult;
}

const PAYLOAD_KEYS = new Set(["label", "intent"]);
const TENANT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Exactly { label, intent }, short non-empty strings. The marker id is never the client's to choose
// (addition 012 item 1): the server generates it, so a client cannot collide with an existing row.
// The API calls this before any database work and answers a typed 422 when it returns null.
export function parseMarkerPayload(value: unknown): MarkerPayload | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => !PAYLOAD_KEYS.has(key))) {
    return null;
  }
  const { label, intent } = record;
  if (typeof label !== "string" || typeof intent !== "string") {
    return null;
  }
  if (label.length < 1 || label.length > 200 || !/^[a-z][a-z0-9_.-]{0,99}$/.test(intent)) {
    return null;
  }
  return { label, intent };
}

export type FoundationCommandPayload =
  | { kind: "create"; payload: MarkerPayload }
  | { kind: "legacy-replay"; payload: MarkerPayload & { marker_id: string } };

// Version-1 recorded intent adapter, replay only. Legacy strings retain their original
// digest semantics; they are never admitted by the strict new-creation parser.
export function parseFoundationCommandPayload(value: unknown): FoundationCommandPayload | null {
  const fresh = parseMarkerPayload(value);
  if (fresh) return { kind: "create", payload: fresh };
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== 3 || Object.keys(record).some((key) => !["marker_id", "label", "intent"].includes(key))) return null;
  if (typeof record.marker_id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(record.marker_id)
    || typeof record.label !== "string" || typeof record.intent !== "string") return null;
  return { kind: "legacy-replay", payload: { marker_id: record.marker_id, label: record.label, intent: record.intent } };
}

async function readReceipt(tx: Tx, authorized: AuthorizedContext, commandId: string): Promise<ReceiptRow | undefined> {
  const rows = await tx.query<ReceiptRow>(
    `SELECT payload_digest, result
     FROM command_receipt
     WHERE tenant_id = $1::uuid AND actor_id = $2::uuid AND command_id = $3::uuid`,
    [authorized.tenantId, authorized.actorId, commandId],
  );
  return rows[0];
}

// An existing receipt answers the retry: a different payload under the same id is a conflict; a
// committed command reports already_applied; a refusal replays the same refusal (design decision T2-004).
function replay(receipt: ReceiptRow, digest: string, commandId: string): CommandResult {
  if (receipt.payload_digest !== digest) {
    return { family: "idempotency_conflict" };
  }
  const prior = receipt.result;
  if (prior.family === "committed") {
    return { family: "already_applied", commandId, committedVersion: prior.committedVersion };
  }
  return prior;
}

// Persist a refusal in the actor's own authorized tenant. A concurrent writer of the same command
// id wins the primary key; then its receipt is the answer.
async function refuse(
  tx: Tx,
  authorized: AuthorizedContext,
  envelope: CommandEnvelope,
  digest: string,
  result: CommandResult,
  createdAt: string,
): Promise<CommandResult> {
  const inserted = await tx.query(
    `INSERT INTO command_receipt
       (tenant_id, actor_id, command_id, payload_digest, result, committed_version, created_at)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::jsonb, NULL, $6::timestamptz)
     ON CONFLICT (tenant_id, actor_id, command_id) DO NOTHING
     RETURNING command_id`,
    [authorized.tenantId, authorized.actorId, envelope.command_id, digest, JSON.stringify(result), createdAt],
  );
  if (inserted.length === 0) {
    const winner = await readReceipt(tx, authorized, envelope.command_id);
    return winner ? replay(winner, digest, envelope.command_id) : result;
  }
  return result;
}

export async function applyFoundationCommand(
  tx: Tx,
  authorized: AuthorizedContext,
  envelope: CommandEnvelope,
  clock: Clock,
): Promise<CommandResult> {
  // Shape validation precedes SQL; legacy admission grants only an owned receipt lookup.
  const parsed = parseFoundationCommandPayload(envelope.payload);
  if (!parsed) throw new Error("marker payload required");
  // A mismatched envelope cannot retrieve even this actor's receipt in its authorized tenant.
  if (typeof envelope.tenant_context !== "string" || typeof authorized.tenantId !== "string"
    || !TENANT_UUID.test(envelope.tenant_context) || !TENANT_UUID.test(authorized.tenantId)
    || envelope.tenant_context.toLowerCase() !== authorized.tenantId.toLowerCase()) return { family: "forbidden" };
  const digest = canonicalDigest(envelope.payload);
  const existing = await readReceipt(tx, authorized, envelope.command_id);
  if (existing) {
    return replay(existing, digest, envelope.command_id);
  }
  // No matching receipt means no legacy creation, version advance, refusal write or outbox.
  if (parsed.kind === "legacy-replay") return { family: "forbidden" };
  const payload = parsed.payload;
  const createdAt = clock.now().toISOString();
  // Conditional optimistic advance (design decision T2-004 item 3): the row lock serializes racers, and the
  // loser re-reads version after the winner commits, so it matches zero rows instead of also
  // committing version N+1.
  const advanced = await tx.query<{ version: number }>(
    `UPDATE tenant_stream SET version = version + 1
     WHERE tenant_id = $1::uuid AND version = $2
     RETURNING version`,
    [authorized.tenantId, envelope.expected_version],
  );
  const committedVersion = advanced[0]?.version;
  if (committedVersion === undefined) {
    const stream = await tx.query<{ version: number }>("SELECT version FROM tenant_stream WHERE tenant_id = $1::uuid", [
      authorized.tenantId,
    ]);
    const currentVersion = stream[0]?.version;
    const result: CommandResult =
      currentVersion === undefined ? { family: "forbidden" } : { family: "version_conflict", currentVersion };
    return refuse(tx, authorized, envelope, digest, result, createdAt);
  }
  const markerId = randomUUID();
  await tx.query("INSERT INTO tenant_marker (tenant_id, marker_id, label) VALUES ($1::uuid, $2::uuid, $3)", [
    authorized.tenantId,
    markerId,
    payload.label,
  ]);
  const outboxId = randomUUID();
  await tx.query(
    `INSERT INTO domain_outbox (tenant_id, outbox_id, command_id, intent, payload, created_at)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::jsonb, $6::timestamptz)`,
    [
      authorized.tenantId,
      outboxId,
      envelope.command_id,
      payload.intent,
      JSON.stringify({ marker_id: markerId, label: payload.label }),
      createdAt,
    ],
  );
  const result: CommandResult = { family: "committed", commandId: envelope.command_id, committedVersion, outboxId };
  await tx.query(
    `INSERT INTO command_receipt
       (tenant_id, actor_id, command_id, payload_digest, result, committed_version, created_at)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::jsonb, $6, $7::timestamptz)`,
    [authorized.tenantId, authorized.actorId, envelope.command_id, digest, JSON.stringify(result), committedVersion, createdAt],
  );
  return result;
}
