/**
 * PLACEHOLDER seats-d02-command-runner
 * Idempotent command boundary for WP-02 until the foundation's runner in @seats/commands replaces it at
 * integration (review F6). It follows the foundation's command_receipt contract and the design decisions
 * decisions.T2-004 items 2 and 3:
 * - the ward's tenant_stream row is locked first, so concurrent commands for one ward are serialized
 *   and a concurrent duplicate sees the first one's receipt (already_applied) instead of aborting;
 * - an exact retry replays the stored outcome, committed or refused, without running the handler;
 *   the same command id with another payload is an idempotency_conflict;
 * - envelope.expected_version must equal the ward's stream version, else version_conflict;
 * - a committed command advances the version with a conditional UPDATE ... WHERE version = expected;
 * - a refusal is stored only after the handler's writes are rolled back to a savepoint (review F14).
 * A placeholder never satisfies a concurrent-replay-restart check on its own.
 */
import type { Tx } from "@seats/db";
import { canonicalDigest, type AuthorizedContext, type Clock, type CommandEnvelope } from "@seats/shared";
import { mayRequestFor, updateFacts, type FactPatch } from "./household.ts";
import { NOT_AVAILABLE, wardToday } from "./records.ts";
import { ok, refuse, type Refusal, type Result } from "./result.ts";

export const PLACEHOLDER_COMMAND_RUNNER = "seats-d02-command-runner";

export type CommandOutcome<T> =
  | { family: "committed"; commandId: string; committedVersion: number; value: T }
  | { family: "already_applied"; commandId: string; committedVersion: number; value: T }
  | { family: "idempotency_conflict" }
  | { family: "version_conflict"; currentVersion: number }
  | Refusal;

type Stored<T> = { family: "committed"; value: T } | { family: "version_conflict"; currentVersion: number } | Refusal;

interface ReceiptRow extends Record<string, unknown> {
  payload_digest: string;
  committed_version: number;
  result: Stored<unknown>;
}

async function writeReceipt(
  tx: Tx,
  actor: AuthorizedContext,
  envelope: CommandEnvelope,
  digest: string,
  stored: Stored<unknown>,
  version: number,
  clock: Clock,
): Promise<void> {
  await tx.query(
    `INSERT INTO command_receipt
       (tenant_id, actor_id, command_id, payload_digest, result, committed_version, created_at)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::jsonb, $6, $7::timestamptz)`,
    [actor.tenantId, actor.actorId, envelope.command_id, digest, JSON.stringify(stored), version, clock.now().toISOString()],
  );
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
  await tx.query(`INSERT INTO tenant_stream (tenant_id, version) VALUES ($1::uuid, 0) ON CONFLICT (tenant_id) DO NOTHING`, [actor.tenantId]);
  const stream = await tx.query<{ version: number }>(`SELECT version FROM tenant_stream WHERE tenant_id = $1::uuid FOR UPDATE`, [actor.tenantId]);
  const currentVersion = stream[0]?.version ?? 0;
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
    const stored = prior.result;
    if (stored.family === "committed") {
      return { family: "already_applied", commandId: envelope.command_id, committedVersion: prior.committed_version, value: stored.value as T };
    }
    return stored;
  }
  if (envelope.expected_version !== currentVersion) {
    const conflict: Stored<T> = { family: "version_conflict", currentVersion };
    await writeReceipt(tx, actor, envelope, digest, conflict, currentVersion, clock);
    return conflict;
  }
  // Review F14: a refused command leaves no effects. The handler runs inside a savepoint that is
  // rolled back before the refusal receipt is stored.
  await tx.query("SAVEPOINT seats_command");
  const result = await handler(envelope.payload);
  if (!result.ok) {
    await tx.query("ROLLBACK TO SAVEPOINT seats_command");
    await writeReceipt(tx, actor, envelope, digest, result, currentVersion, clock);
    return result;
  }
  await tx.query("RELEASE SAVEPOINT seats_command");
  const advanced = await tx.query<{ version: number }>(
    `UPDATE tenant_stream SET version = version + 1 WHERE tenant_id = $1::uuid AND version = $2 RETURNING version`,
    [actor.tenantId, envelope.expected_version],
  );
  const committedVersion = advanced[0]?.version;
  if (committedVersion === undefined) throw new Error("tenant stream moved while locked");
  await writeReceipt(tx, actor, envelope, digest, { family: "committed", value: result.value }, committedVersion, clock);
  return { family: "committed", commandId: envelope.command_id, committedVersion, value: result.value };
}

/** Command path: request authority after guardian end at 18 and household separation. */
export function commitRequestFor(
  tx: Tx,
  actor: AuthorizedContext,
  envelope: CommandEnvelope,
  clock: Clock,
  personId: string,
): Promise<CommandOutcome<{ personId: string }>> {
  return runCommand(tx, actor, envelope, clock, async () => {
    const on = await wardToday(tx, actor.tenantId, clock.now());
    if (!(await mayRequestFor(tx, actor, personId, on))) return refuse("not_found", "person", NOT_AVAILABLE);
    return ok({ personId });
  });
}

/** Command path: fact edits use the same manage rules, including guardian end and household separation. */
export function commitFactUpdate(
  tx: Tx,
  actor: AuthorizedContext,
  envelope: CommandEnvelope,
  clock: Clock,
  personId: string,
  expectedRevision: number,
  patch: FactPatch,
): Promise<CommandOutcome<{ revision: number }>> {
  return runCommand(tx, actor, envelope, clock, () => updateFacts(tx, actor, clock, personId, expectedRevision, patch));
}
