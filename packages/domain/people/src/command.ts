/**
 * Idempotent command boundary for WP-02, following the foundation's command_receipt contract:
 * an exact retry returns the stored result; the same command id with another payload is an
 * idempotency_conflict; a refusal stores nothing, so a retry is evaluated again.
 * Concurrency is decided by per-record revisions inside each handler; the ward stream version
 * is advanced for every committed command and recorded as committed_version.
 * Candidate for promotion into @seats/commands (D13-owned) once reviewed.
 */
import type { Tx } from "@seats/db";
import { canonicalDigest, type AuthorizedContext, type Clock, type CommandEnvelope } from "@seats/shared";
import type { Refusal, Result } from "./result.ts";

export type CommandOutcome<T> =
  | { family: "committed"; commandId: string; committedVersion: number; value: T }
  | { family: "already_applied"; commandId: string; committedVersion: number; value: T }
  | { family: "idempotency_conflict" }
  | Refusal;

interface ReceiptRow extends Record<string, unknown> {
  payload_digest: string;
  committed_version: number;
  result: { value: unknown };
}

export async function runCommand<T>(
  tx: Tx,
  actor: AuthorizedContext,
  envelope: CommandEnvelope,
  clock: Clock,
  handler: (payload: unknown) => Promise<Result<T>>,
): Promise<CommandOutcome<T>> {
  if (envelope.tenant_context !== actor.tenantId) {
    return { ok: false, family: "forbidden", reason: "tenant", message: "That community is not available." };
  }
  const digest = canonicalDigest(envelope.payload);
  const prior = (
    await tx.query<ReceiptRow>(
      `SELECT payload_digest, committed_version, result
       FROM command_receipt
       WHERE tenant_id = $1::uuid AND actor_id = $2::uuid AND command_id = $3::uuid`,
      [actor.tenantId, actor.actorId, envelope.command_id],
    )
  )[0];
  if (prior) {
    if (prior.payload_digest !== digest) return { family: "idempotency_conflict" };
    return {
      family: "already_applied",
      commandId: envelope.command_id,
      committedVersion: prior.committed_version,
      value: prior.result.value as T,
    };
  }
  const result = await handler(envelope.payload);
  if (!result.ok) return result;
  const stream = await tx.query<{ version: number }>(
    `INSERT INTO tenant_stream (tenant_id, version) VALUES ($1::uuid, 1)
     ON CONFLICT (tenant_id) DO UPDATE SET version = tenant_stream.version + 1
     RETURNING version`,
    [actor.tenantId],
  );
  const committedVersion = stream[0]?.version ?? 0;
  await tx.query(
    `INSERT INTO command_receipt
       (tenant_id, actor_id, command_id, payload_digest, result, committed_version, created_at)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::jsonb, $6, $7::timestamptz)`,
    [
      actor.tenantId,
      actor.actorId,
      envelope.command_id,
      digest,
      JSON.stringify({ family: "committed", value: result.value }),
      committedVersion,
      clock.now().toISOString(),
    ],
  );
  return { family: "committed", commandId: envelope.command_id, committedVersion, value: result.value };
}
