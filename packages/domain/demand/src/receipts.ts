/**
 * Shared idempotency for demand commands: one (tenant, actor, command_id) has exactly one outcome.
 * A refused command also stores its refusal (INT2 ruling decisions.T2-004 item 2), so a retry
 * replays the same outcome without re-evaluating against a clock or state that has since moved.
 */
import type { Tx } from "@seats/db";
import type { AuthorizedContext } from "@seats/shared";

export type PriorReceipt =
  | { kind: "none" }
  | { kind: "same"; result: Record<string, unknown>; committedVersion: number }
  | { kind: "conflict" };

/** Serializes replays of one command; taken first, before any occurrence or request lock. */
export async function lockCommand(tx: Tx, authorized: AuthorizedContext, commandId: string): Promise<void> {
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
    `demand:command:${authorized.tenantId}:${authorized.actorId}:${commandId}`,
  ]);
}

export async function lockKey(tx: Tx, key: string): Promise<void> {
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [key]);
}

/** A receipt for this command id with another payload or another command kind is a conflict. */
export async function priorReceipt(
  tx: Tx,
  authorized: AuthorizedContext,
  commandId: string,
  digest: string,
  kind: string,
): Promise<PriorReceipt> {
  const rows = await tx.query<{ payload_digest: string; committed_version: number; result: Record<string, unknown> }>(
    `SELECT payload_digest, committed_version, result FROM command_receipt
     WHERE tenant_id = $1::uuid AND actor_id = $2::uuid AND command_id = $3::uuid`,
    [authorized.tenantId, authorized.actorId, commandId],
  );
  const row = rows[0];
  if (!row) {
    return { kind: "none" };
  }
  if (row.payload_digest !== digest || row.result.kind !== kind) {
    return { kind: "conflict" };
  }
  return { kind: "same", result: row.result, committedVersion: row.committed_version };
}

/** Stores the outcome under its command kind; a refusal stores committed_version 0. */
export async function storeReceipt(
  tx: Tx,
  authorized: AuthorizedContext,
  commandId: string,
  digest: string,
  kind: string,
  result: { family: string } & Record<string, unknown>,
  committedVersion: number,
  createdAt: string,
): Promise<void> {
  await tx.query(
    `INSERT INTO command_receipt (tenant_id, actor_id, command_id, payload_digest, result, committed_version, created_at)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::jsonb, $6, $7::timestamptz)`,
    [authorized.tenantId, authorized.actorId, commandId, digest, JSON.stringify({ ...result, kind }), committedVersion, createdAt],
  );
}

/** What a replay returns: already_applied for a commit, otherwise the stored refusal itself. */
export function replayed(prior: Extract<PriorReceipt, { kind: "same" }>, commandId: string): Record<string, unknown> {
  const { kind: _kind, ...stored } = prior.result;
  if (stored.family === "committed") {
    return {
      family: "already_applied",
      commandId,
      ...(stored.requestId !== undefined ? { requestId: stored.requestId } : {}),
      ...(stored.occurrenceId !== undefined ? { occurrenceId: stored.occurrenceId } : {}),
      committedVersion: prior.committedVersion,
    };
  }
  return stored;
}

export async function appendOutbox(
  tx: Tx,
  tenantId: string,
  outboxId: string,
  commandId: string,
  intent: string,
  payload: Record<string, unknown>,
  createdAt: string,
): Promise<void> {
  await tx.query(
    `INSERT INTO domain_outbox (tenant_id, outbox_id, command_id, intent, payload, created_at)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::jsonb, $6::timestamptz)`,
    [tenantId, outboxId, commandId, intent, JSON.stringify(payload), createdAt],
  );
}

export interface CommandFrame<R> {
  digest: string;
  /** Set when this command id already has an outcome: the replay to return as-is. */
  done: R | null;
  /** Stores a refusal receipt and returns the refusal. */
  refuse: <F extends R & { family: string }>(result: F) => Promise<F>;
}

/** Command key lock, receipt replay and a refusal writer, shared by demand commands. */
export async function beginCommand<R>(
  tx: Tx,
  authorized: AuthorizedContext,
  envelope: { command_id: string; payload: unknown },
  kind: string,
  digestOf: (value: unknown) => string,
  nowIso: () => string,
): Promise<CommandFrame<R>> {
  const digest = digestOf({ kind, payload: envelope.payload });
  await lockCommand(tx, authorized, envelope.command_id);
  const prior = await priorReceipt(tx, authorized, envelope.command_id, digest, kind);
  const refuse = async <F extends R & { family: string }>(result: F): Promise<F> => {
    await storeReceipt(tx, authorized, envelope.command_id, digest, kind, result as { family: string } & Record<string, unknown>, 0, nowIso());
    return result;
  };
  if (prior.kind === "conflict") {
    return { digest, done: { family: "idempotency_conflict" } as R, refuse };
  }
  if (prior.kind === "same") {
    return { digest, done: replayed(prior, envelope.command_id) as R, refuse };
  }
  return { digest, done: null, refuse };
}
