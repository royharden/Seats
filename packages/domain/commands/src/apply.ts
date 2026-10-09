import { randomUUID } from "node:crypto";
import type { AuthorizedContext, Clock, CommandEnvelope, CommandResult } from "@seats/shared";
import { canonicalDigest } from "@seats/shared";

export interface Tx {
  query<T extends Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]>;
}

interface MarkerPayload {
  marker_id: string;
  label: string;
  intent: string;
}

interface ReceiptRow extends Record<string, unknown> {
  payload_digest: string;
  committed_version: number;
  result_family: string;
}

function markerPayload(value: unknown): MarkerPayload {
  if (!value || typeof value !== "object") {
    throw new Error("marker payload required");
  }
  const record = value as Record<string, unknown>;
  const markerId = record.marker_id;
  const label = record.label;
  const intent = record.intent;
  if (typeof markerId !== "string" || typeof label !== "string" || typeof intent !== "string") {
    throw new Error("marker payload required");
  }
  return { marker_id: markerId, label, intent };
}

export async function applyFoundationCommand(
  tx: Tx,
  authorized: AuthorizedContext,
  envelope: CommandEnvelope,
  clock: Clock,
): Promise<CommandResult> {
  if (envelope.tenant_context !== authorized.tenantId) {
    return { family: "forbidden" };
  }
  const digest = canonicalDigest(envelope.payload);
  const existing = await tx.query<ReceiptRow>(
    `SELECT payload_digest, committed_version, result->>'family' AS result_family
     FROM command_receipt
     WHERE tenant_id = $1::uuid AND actor_id = $2::uuid AND command_id = $3::uuid`,
    [authorized.tenantId, authorized.actorId, envelope.command_id],
  );
  const prior = existing[0];
  if (prior) {
    if (prior.payload_digest !== digest) {
      return { family: "idempotency_conflict" };
    }
    return {
      family: "already_applied",
      commandId: envelope.command_id,
      committedVersion: prior.committed_version,
    };
  }
  const stream = await tx.query<{ version: number }>(
    "SELECT version FROM tenant_stream WHERE tenant_id = $1::uuid",
    [authorized.tenantId],
  );
  const currentVersion = stream[0]?.version;
  if (currentVersion === undefined) {
    return { family: "forbidden" };
  }
  if (currentVersion !== envelope.expected_version) {
    return { family: "version_conflict", currentVersion };
  }
  const payload = markerPayload(envelope.payload);
  const committedVersion = currentVersion + 1;
  const createdAt = clock.now().toISOString();
  await tx.query(
    "UPDATE tenant_stream SET version = $2 WHERE tenant_id = $1::uuid",
    [authorized.tenantId, committedVersion],
  );
  await tx.query(
    "INSERT INTO tenant_marker (tenant_id, marker_id, label) VALUES ($1::uuid, $2::uuid, $3)",
    [authorized.tenantId, payload.marker_id, payload.label],
  );
  const outboxId = randomUUID();
  await tx.query(
    `INSERT INTO domain_outbox (tenant_id, outbox_id, command_id, intent, payload, created_at)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::jsonb, $6::timestamptz)`,
    [
      authorized.tenantId,
      outboxId,
      envelope.command_id,
      payload.intent,
      JSON.stringify({ marker_id: payload.marker_id, label: payload.label }),
      createdAt,
    ],
  );
  const result: CommandResult = {
    family: "committed",
    commandId: envelope.command_id,
    committedVersion,
    outboxId,
  };
  await tx.query(
    `INSERT INTO command_receipt
       (tenant_id, actor_id, command_id, payload_digest, result, committed_version, created_at)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::jsonb, $6, $7::timestamptz)`,
    [
      authorized.tenantId,
      authorized.actorId,
      envelope.command_id,
      digest,
      JSON.stringify(result),
      committedVersion,
      createdAt,
    ],
  );
  return result;
}
