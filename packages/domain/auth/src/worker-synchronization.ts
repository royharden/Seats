/** Required current-authority mutex only. No worker purpose or member authority
 * is established by success. Actual lease/origin/scope verification follows in
 * this SAME transaction; D33 direct SQL entry must independently call the helper
 * first. All canonical writers need the same pre-row-lock order. Lease/purpose and all-writer runtime proof remain separate.
 */
export interface WorkerSynchronizationTx {
  query<T extends Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]>;
}
export class WorkerAuthoritySynchronizationUnavailableError extends Error {
  constructor() { super("Worker synchronization unavailable; transaction rollback required."); }
}
export async function lockWorkerCurrentAuthority(tx: WorkerSynchronizationTx): Promise<void> {
  let rows: Array<{ locked: boolean }>;
  try {
    rows = await tx.query<{ locked: boolean }>("SELECT public.seats_lock_worker_authority() AS locked");
  } catch {
    throw new WorkerAuthoritySynchronizationUnavailableError();
  }
  if (rows.length !== 1 || rows[0]?.locked !== true) throw new WorkerAuthoritySynchronizationUnavailableError();
}
