type Journal = "suppression" | "deletion";

export interface RestoreIdentity {
  readonly tenantId: string;
  readonly backupId: string;
  readonly restoreId: string;
}

/** Independently pinned stream and sequence interval (after, through]. */
export interface ReplayRequirement {
  readonly streamId: string;
  readonly after: number;
  readonly through: number;
}

export interface RecoveryTarget extends RestoreIdentity {
  readonly suppression: ReplayRequirement;
  readonly deletion: ReplayRequirement;
}

interface RestoreReceipt extends RestoreIdentity {
  readonly suppression: unknown;
  readonly deletion: unknown;
}

export interface ReplayReceipt extends RestoreIdentity, ReplayRequirement {
  readonly journal: Journal;
  readonly status: "complete" | "partial" | "failed";
  /** Contiguous, durably applied prefix, including the resolved effects of replay. */
  readonly appliedThrough: number;
}

function validId(value: unknown): boolean {
  return typeof value === "string" && value.length > 0 && value.trim() === value;
}

function matches(target: RestoreIdentity, receipt: RestoreIdentity): boolean {
  return target.tenantId === receipt.tenantId && target.backupId === receipt.backupId
    && target.restoreId === receipt.restoreId;
}

function complete(target: RecoveryTarget, journal: Journal, restoredAt: unknown,
  receipt?: ReplayReceipt | null): boolean {
  const required = target[journal];
  return !!required && validId(required.streamId)
    && Number.isSafeInteger(required.after) && required.after >= 0
    && Number.isSafeInteger(required.through) && required.through >= required.after
    && restoredAt === required.after && !!receipt && matches(target, receipt)
    && receipt.journal === journal && receipt.streamId === required.streamId
    && receipt.after === required.after && receipt.through === required.through
    && receipt.status === "complete" && receipt.appliedThrough === required.through;
}

/** A receipt check only. The operator checkpoint and access/send controls are separate. */
export function recoveryReadiness(target: RecoveryTarget, restore?: RestoreReceipt | null,
  suppression?: ReplayReceipt | null, deletion?: ReplayReceipt | null): "hold" | "replay-complete" {
  if (!target || !validId(target.tenantId) || !validId(target.backupId) || !validId(target.restoreId)
    || !restore || !matches(target, restore)
    || target.suppression?.streamId === target.deletion?.streamId) return "hold";
  return complete(target, "suppression", restore.suppression, suppression)
    && complete(target, "deletion", restore.deletion, deletion) ? "replay-complete" : "hold";
}
