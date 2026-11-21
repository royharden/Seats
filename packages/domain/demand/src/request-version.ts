import type { Tx } from "@seats/db";

/** Call only after the occurrence lock. Revalidate the version at the write itself. */
export async function advanceRequestVersion(tx: Tx, tenantId: string, requestId: string): Promise<number> {
  const rows = await tx.query<{ version: number }>(
    "SELECT version FROM ride_request WHERE tenant_id = $1::uuid AND request_id = $2::uuid FOR UPDATE",
    [tenantId, requestId],
  );
  const expected = rows[0]?.version;
  if (expected === undefined) throw new Error("request missing under occurrence lock");
  const updated = await tx.query<{ version: number }>(
    "UPDATE ride_request SET version = version + 1 WHERE tenant_id = $1::uuid AND request_id = $2::uuid AND version = $3 RETURNING version",
    [tenantId, requestId, expected],
  );
  const next = updated[0]?.version;
  if (next === undefined) throw new Error("request moved under occurrence lock");
  return next;
}
