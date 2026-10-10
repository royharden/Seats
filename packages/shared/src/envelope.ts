import { z } from "zod";

export const commandEnvelopeSchema = z.object({
  command_id: z.string().uuid(),
  expected_version: z.number().int().nonnegative(),
  tenant_context: z.string().uuid(),
  payload: z.unknown(),
});

export type CommandEnvelope = z.infer<typeof commandEnvelopeSchema>;

export interface AuthorizedContext {
  actorId: string;
  tenantId: string;
  capabilities: readonly string[];
}

export type CommandResult =
  | { family: "committed"; commandId: string; committedVersion: number; outboxId: string }
  | { family: "already_applied"; commandId: string; committedVersion: number }
  | { family: "idempotency_conflict" }
  | { family: "version_conflict"; currentVersion: number }
  | { family: "forbidden" };
